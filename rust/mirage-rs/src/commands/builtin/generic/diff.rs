use std::borrow::Cow;
use std::collections::VecDeque;
use std::future::Future;
use std::hash::{BuildHasher, Hasher};
use std::ops::Range;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll, Waker};

use foldhash::fast::RandomState;

use crate::commands::builtin::generic::cmp::indexed;
use crate::task::pause;
use crate::utils::regex::{Regex, STEPS, Step};
use crate::utils::width::char_width;
use crate::{PIECE, Stream, StreamError};
use similar::{DiffOp, DiffTag, udiff::UnifiedHunkHeader};

mod config;
mod key;
mod merged;
mod search;
mod typed;

use config::Config;
use key::{Keys, PART, blank};
use merged::Part;
use search::{Pace, Search};
use typed::{Mode, patterns, typed_bytes};

const BINARY_PROBE_BYTES: usize = 4096;
/// The lines past which a comparison pins what each side holds once and
/// searches only between the pins; below it one search covers everything.
const ANCHORED_LINES: usize = 1 << 17;
/// The bytes of a line that cost a comparison as much as one more line.
const LINE_BYTES: usize = 32;
/// What a comparison's tables hold for each line, in bytes.
const LINE_TABLES: usize = 40;
/// The most a comparison holds, its inputs and their tables: past it diff
/// fails as it does once memory runs out.
#[cfg(not(test))]
const MAX_HELD: usize = crate::constants::MAX_HELD;
#[cfg(test)]
const MAX_HELD: usize = 16 << 20;
/// The bytes of a matched line a hunk header carries.
const FUNCTION_BYTES: usize = 40;
/// What `-p` looks for: a line that opens with a letter, `$` or `_`.
const C_FUNCTION: &[u8] = b"^[[:alpha:]$_]";
/// The output one render step writes at most. A host's `drain_steps` call
/// stops once it holds a `PIECE`, so what it hands the host stays within
/// 64 KiB.
const WINDOW: usize = (64 << 10) - PIECE;

/// A stream's metadata: the outcome, whether the inputs are `binary`, which
/// shows no line of them, the context, and once the config's `typed` options
/// were read (`checked`) what they settled: `mode`,
/// `tab_size`, `line_formats` and `group_formats`.
fn reported(config: &Config, checked: bool, outcome: &str, binary: bool) -> String {
    let mut metadata = serde_json::json!({"outcome": outcome, "context": config.context});
    if binary {
        metadata["binary"] = serde_json::json!(true);
    }
    if checked {
        metadata["mode"] = serde_json::json!(config.mode);
        metadata["tab_size"] = serde_json::json!(config.tab_size);
        metadata["line_formats"] = serde_json::json!(config.line_formats);
        metadata["group_formats"] = serde_json::json!(config.group_formats);
    }
    metadata.to_string()
}

/// The `-W` width: each value typed a positive decimal, all of them one
/// width, 130 when none is typed.
fn output_width(typed: &[String]) -> Result<usize, StreamError> {
    let mut width = None;
    for text in typed {
        typed::positive(&mut width, "width", text)?;
    }
    Ok(typed::columns(width, 130))
}

pub fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let mut config: Config = crate::parse_config(config)?;
    let checked = config.typed.is_some();
    if let Some(typed) = config.typed.take() {
        let settled = typed::settle(&typed, config.utf8)?;
        config.mode = settled.mode;
        config.context = settled.context;
        config.tab_size = settled.tab_size;
        config.line_formats = settled.line_formats;
        config.group_formats = settled.group_formats;
    }
    config.tab_size = config.tab_size.max(1);
    let formats = if config.mode == Mode::Merged {
        Formats::read(&config)?
    } else {
        Formats::default()
    };
    let width = output_width(&config.widths)?;
    let ignore = patterns(&config.ignore_lines, config.utf8)?;
    let mut functions = patterns(&config.function_lines, config.utf8)?;
    if config.show_c_function {
        functions.extend(patterns(
            &[String::from_utf8_lossy(C_FUNCTION).into_owned()],
            config.utf8,
        )?);
    }
    // -B, -I and --strip-trailing-cr need the whole pair, so -q under one
    // of them takes the full diff and prints nothing. So does a script that
    // compares lines, which reports a last one without its newline.
    let whole = config.ignore_blank_lines
        || !ignore.is_empty()
        || config.strip_trailing_cr
        || config.mode == Mode::Ed && config.rewrites();
    if config.brief && !whole {
        let lines = if config.rewrites() { None } else { Some(false) };
        return Ok(Box::new(Brief {
            config,
            checked,
            held: [Vec::new(), Vec::new()],
            at: [0; 2],
            searched: [0; 2],
            ended: [false; 2],
            lines,
            keys: Default::default(),
            whole: [false; 2],
            paused: false,
            differ: None,
        }));
    }
    Ok(Box::new(Diff {
        config: Arc::new(config),
        checked,
        formats,
        layout: Layout::new(width),
        ignore,
        functions,
        found: None,
        scanned: 0,
        searching: None,
        pattern: 0,
        paused: false,
        held: Held::default(),
        comparing: None,
        inputs: [Vec::new(), Vec::new()],
        ended: [false; 2],
        pieces: VecDeque::new(),
        records: [vec![0], vec![0]],
        hunks: VecDeque::new(),
        ops: VecDeque::new(),
        stderr: Vec::new(),
        status: 0,
        equal: true,
        binary: false,
    }))
}

/// The side-by-side columns for a width: where the right column starts,
/// how wide each one is, and where the gutter's mark goes, the mark centred
/// between the two and tabs counted at `tab` columns.
struct Layout {
    width: usize,
    half: usize,
    right: usize,
    mark: usize,
}
impl Layout {
    fn new(width: usize) -> Self {
        Self {
            width,
            half: 0,
            right: 0,
            mark: 0,
        }
    }

    fn with_tab(width: usize, tab: usize) -> Self {
        let offset = (width + tab + 3) / (2 * tab) * tab;
        let half = offset.saturating_sub(3).min(width.saturating_sub(offset));
        let right = if half > 0 { offset } else { width };
        Self {
            width,
            half,
            right,
            mark: (half + right).saturating_sub(1) / 2,
        }
    }
}

/// A merged output's formats, read: a line format for the old, the new
/// and the unchanged lines, and a group format for the old, the new, the
/// unchanged and the changed groups.
#[derive(Default)]
struct Formats {
    lines: [Vec<merged::LineItem>; 3],
    groups: [Vec<merged::GroupItem>; 4],
}
impl Formats {
    fn read(config: &Config) -> Result<Self, StreamError> {
        let mut formats = Self::default();
        for (items, format) in formats.lines.iter_mut().zip(&config.line_formats) {
            *items = merged::line_format(&typed_bytes(format)?);
        }
        for (items, format) in formats.groups.iter_mut().zip(&config.group_formats) {
            *items = merged::group_format(&typed_bytes(format)?);
        }
        Ok(formats)
    }
}

/// The bytes a comparison holds: its inputs, their lines' keys and the
/// tables over them.
#[derive(Default)]
struct Held(usize);

impl Held {
    /// Hold `bytes` more, or fail as diff does once memory runs out.
    fn add(&mut self, bytes: usize) -> Result<(), StreamError> {
        self.0 = self.0.saturating_add(bytes);
        if self.0 > MAX_HELD {
            return Err(StreamError::refusal(b"memory exhausted", 2));
        }
        Ok(())
    }
}

/// Changes and the equal lines between them, in the order they are printed;
/// a change comes with whether `-B` or `-I` set it aside.
type Ops = VecDeque<(DiffOp, bool)>;

/// What comparing two inputs found: the inputs again, where each of their
/// lines ends, and what is left to print, by hunk in the formats that print
/// hunks.
struct Compared {
    inputs: [Vec<u8>; 2],
    records: [Vec<usize>; 2],
    binary: bool,
    equal: bool,
    ops: Ops,
    hunks: VecDeque<Ops>,
}

type Comparing = Pin<Box<dyn Future<Output = Result<Compared, StreamError>> + Send + Sync>>;

struct Diff {
    config: Arc<Config>,
    /// Whether the typed options were read, which `metadata` then reports.
    checked: bool,
    formats: Formats,
    layout: Layout,
    ignore: Vec<Regex>,
    functions: Vec<Regex>,
    /// The old line a hunk header last named, how far the search for one
    /// has read, and where a search that ran out of steps stopped.
    found: Option<usize>,
    scanned: usize,
    searching: Option<usize>,
    pattern: usize,
    /// Whether the last hunk has to wait for a search to resume.
    paused: bool,
    held: Held,
    /// The comparison of the whole inputs, while it runs.
    comparing: Option<Comparing>,
    inputs: [Vec<u8>; 2],
    ended: [bool; 2],
    pieces: VecDeque<Piece>,
    /// Where each line of the inputs ends, 0 first.
    records: [Vec<usize>; 2],
    hunks: VecDeque<Ops>,
    ops: Ops,
    stderr: Vec<u8>,
    status: i32,
    equal: bool,
    binary: bool,
}

/// Lines by where each of them ends, 0 first.
#[derive(Clone, Copy)]
struct Lines<'a> {
    bytes: &'a [u8],
    ends: &'a [usize],
}

impl<'a> Lines<'a> {
    fn len(&self) -> usize {
        self.ends.len() - 1
    }
    fn line(&self, at: usize) -> &'a [u8] {
        &self.bytes[self.ends[at]..self.ends[at + 1]]
    }
    /// The lines as the options compare them, and where each ends.
    async fn keys(
        &self,
        config: &Config,
        held: &mut Held,
        pace: &mut Pace,
    ) -> Result<(Vec<u8>, Vec<usize>), StreamError> {
        let mut room = self.bytes.len();
        held.add(room + size_of_val(self.ends))?;
        let mut keys = Keys::default();
        keys.bytes.reserve_exact(room);
        let mut ends = Vec::with_capacity(self.ends.len());
        ends.push(0);
        for at in 0..self.len() {
            let line = self.line(at);
            loop {
                let whole = keys.read(line, config);
                if keys.bytes.len() > room {
                    held.add(keys.bytes.len() - room)?;
                    room = keys.bytes.len();
                }
                pace.spend(1 + line.len().min(PART)).await;
                if whole {
                    break;
                }
            }
            ends.push(keys.bytes.len());
        }
        Ok((keys.bytes, ends))
    }
}

/// Whether two texts are the same.
async fn same(a: &[u8], b: &[u8], pace: &mut Pace) -> bool {
    if a.len() != b.len() {
        return false;
    }
    for (a, b) in a.chunks(PART).zip(b.chunks(PART)) {
        if a != b {
            return false;
        }
        pace.spend(1 + a.len() / LINE_BYTES).await;
    }
    true
}

/// Both inputs' lines as numbers, equal lines the same one, the old side's
/// first; and for each number how many lines of each side hold it, two at
/// most.
struct Numbered {
    numbers: Vec<u32>,
    old_len: usize,
    held: Vec<[u8; 2]>,
}

impl Numbered {
    fn sides(&self) -> (&[u32], &[u32]) {
        self.numbers.split_at(self.old_len)
    }
    fn on_both_once(&self, number: u32) -> bool {
        self.held[number as usize] == [1, 1]
    }
}

/// Numbers the lines through one table of four bytes a slot: each slot names
/// the first line holding a text, so a text is kept once and only as an
/// offset.
async fn numbered(old: Lines<'_>, new: Lines<'_>, pace: &mut Pace) -> Numbered {
    let (old_len, total) = (old.len(), old.len() + new.len());
    let text = |at: usize| {
        if at < old_len {
            old.line(at)
        } else {
            new.line(at - old_len)
        }
    };
    let slots = (total + total / 3 + 1).next_power_of_two();
    let mut table = vec![0u32; slots];
    let mut numbers = vec![0u32; total];
    let mut held: Vec<[u8; 2]> = Vec::new();
    let state = RandomState::default();
    for at in 0..total {
        let line = text(at);
        let mut hasher = state.build_hasher();
        for part in line.chunks(PART) {
            hasher.write(part);
            pace.spend(part.len() / LINE_BYTES).await;
        }
        let mut slot = hasher.finish() as usize & (slots - 1);
        let number = loop {
            let first = table[slot] as usize;
            if first == 0 {
                table[slot] = at as u32 + 1;
                held.push([0, 0]);
                break held.len() - 1;
            }
            if same(text(first - 1), line, pace).await {
                break numbers[first - 1] as usize;
            }
            slot = (slot + 1) & (slots - 1);
        };
        numbers[at] = number as u32;
        let count = &mut held[number][usize::from(at >= old_len)];
        *count = (*count + 1).min(2);
        pace.spend(1).await;
    }
    held.shrink_to_fit();
    Numbered {
        numbers,
        old_len,
        held,
    }
}

/// The longest run of lines each side holds once that stands in the same
/// order on both, as (old, new) positions.
async fn pins(numbered: &Numbered, pace: &mut Pace) -> Vec<(u32, u32)> {
    let (old, new) = numbered.sides();
    let mut in_new = vec![0u32; numbered.held.len()];
    for (at, number) in new.iter().enumerate() {
        if numbered.on_both_once(*number) {
            in_new[*number as usize] = at as u32;
        }
        pace.spend(1).await;
    }
    let mut pairs = Vec::new();
    for (at, number) in old.iter().enumerate() {
        if numbered.on_both_once(*number) {
            pairs.push((at as u32, in_new[*number as usize]));
        }
        pace.spend(1).await;
    }
    drop(in_new);
    let mut tails: Vec<u32> = Vec::new();
    let mut before = vec![u32::MAX; pairs.len()];
    for (at, pair) in pairs.iter().enumerate() {
        let longest = tails
            .last()
            .is_some_and(|tail| pairs[*tail as usize].1 < pair.1);
        let length = if longest {
            tails.len()
        } else {
            tails.partition_point(|tail| pairs[*tail as usize].1 < pair.1)
        };
        if length > 0 {
            before[at] = tails[length - 1];
        }
        if length == tails.len() {
            tails.push(at as u32);
        } else {
            tails[length] = at as u32;
        }
        pace.spend(1).await;
    }
    let mut chain = Vec::with_capacity(tails.len());
    let mut at = tails.last().copied().unwrap_or(u32::MAX);
    while at != u32::MAX {
        chain.push(pairs[at as usize]);
        at = before[at as usize];
    }
    chain.reverse();
    chain
}

fn push_equal(ops: &mut Vec<DiffOp>, old_index: usize, new_index: usize, count: usize) {
    if let Some(DiffOp::Equal { len, .. }) = ops.last_mut() {
        *len += count;
    } else {
        ops.push(DiffOp::Equal {
            old_index,
            new_index,
            len: count,
        });
    }
}

/// One stretch between pins. Nothing in it can match when no line of its old
/// side stands anywhere in the new input, so that takes no search.
async fn search_between(
    numbered: &Numbered,
    old_range: Range<usize>,
    new_range: Range<usize>,
    search: &mut Search,
    ops: &mut Vec<DiffOp>,
    pace: &mut Pace,
) {
    let (old, new) = numbered.sides();
    let matchless = old[old_range.clone()]
        .iter()
        .all(|number| numbered.held[*number as usize][1] == 0);
    pace.spend(old_range.len()).await;
    if !matchless {
        for op in search.changes(old, old_range, new, new_range, pace).await {
            match op {
                DiffOp::Equal {
                    old_index,
                    new_index,
                    len,
                } => push_equal(ops, old_index, new_index, len),
                other => ops.push(other),
            }
        }
        return;
    }
    let (old_index, new_index) = (old_range.start, new_range.start);
    ops.push(match (old_range.len(), new_range.len()) {
        (0, new_len) => DiffOp::Insert {
            old_index,
            new_index,
            new_len,
        },
        (old_len, 0) => DiffOp::Delete {
            old_index,
            old_len,
            new_index,
        },
        (old_len, new_len) => DiffOp::Replace {
            old_index,
            old_len,
            new_index,
            new_len,
        },
    });
}

/// A comparison of large inputs: the lines each side holds once are pinned
/// first and only the stretches between them searched, so what a search
/// keeps a line for is kept for a stretch at a time. A change cannot slide
/// across a pin, which would take a second copy of that line, and a pinned
/// line that changed order is reported as removed and added.
async fn anchored_ops(numbered: &Numbered, search: &mut Search, pace: &mut Pace) -> Vec<DiffOp> {
    let (old, new) = numbered.sides();
    let chain = pins(numbered, pace).await;
    let mut ops = Vec::new();
    let (mut at_old, mut at_new) = (0, 0);
    for pin in chain.iter().map(Some).chain([None]) {
        let (to_old, to_new) =
            pin.map_or((old.len(), new.len()), |(o, n)| (*o as usize, *n as usize));
        if at_old < to_old || at_new < to_new {
            let (old_range, new_range) = (at_old..to_old, at_new..to_new);
            search_between(numbered, old_range, new_range, search, &mut ops, pace).await;
        }
        if pin.is_some() {
            push_equal(&mut ops, to_old, to_new, 1);
        }
        (at_old, at_new) = (to_old + 1, to_new + 1);
        pace.spend(1).await;
    }
    ops
}

/// The changes between two inputs, each line as the options compare it.
async fn changes(
    config: &Config,
    [old, new]: [Lines<'_>; 2],
    held: &mut Held,
    pace: &mut Pace,
) -> Result<Vec<DiffOp>, StreamError> {
    let lines = old.len() + new.len();
    let numbers = if config.rewrites() || config.mode == Mode::Ed {
        let old = old.keys(config, held, pace).await?;
        let new = new.keys(config, held, pace).await?;
        let [old, new] = [&old, &new].map(|(bytes, ends)| Lines { bytes, ends });
        numbered(old, new, pace).await
    } else {
        numbered(old, new, pace).await
    };
    let mut search = Search::new(numbers.held.len());
    if !config.minimal && lines >= ANCHORED_LINES {
        return Ok(anchored_ops(&numbers, &mut search, pace).await);
    }
    let (old, new) = numbers.sides();
    Ok(search
        .changes(old, 0..old.len(), new, 0..new.len(), pace)
        .await)
}

/// Whether `-B` or `-I` set a line aside: blank as the options compare it,
/// or matched by a pattern.
async fn set_aside(
    config: &Config,
    ignore: &mut [Regex],
    line: &[u8],
    budget: &mut u64,
    pace: &mut Pace,
) -> bool {
    let text = line.strip_suffix(b"\n").unwrap_or(line);
    if config.ignore_blank_lines && blank(text, config, pace).await {
        return true;
    }
    for regex in ignore {
        loop {
            match regex.matches(text, 0, text.len(), budget) {
                Step::Done(true) => return true,
                Step::Done(false) => break,
                Step::Paused => pause().await,
            }
            *budget = STEPS;
        }
    }
    false
}

/// Equal lines between two changes.
#[derive(Clone, Copy)]
struct Gap {
    old: usize,
    new: usize,
    len: usize,
}

impl Gap {
    /// The first `len` lines of it, or the last.
    fn part(self, len: usize, last: bool) -> (DiffOp, bool) {
        let from = if last { self.len - len } else { 0 };
        (
            DiffOp::Equal {
                old_index: self.old + from,
                new_index: self.new + from,
                len,
            },
            false,
        )
    }
}

/// Changes as hunks, with the equal lines around them: a change goes with the
/// one before it no further off than twice the context, and one set aside
/// only nearer than the context is long. A hunk whose changes were all set
/// aside is none.
#[derive(Default)]
struct Hunks {
    context: usize,
    /// The equal lines since the last change.
    gap: Option<Gap>,
    open: Ops,
    wanted: bool,
    done: VecDeque<Ops>,
}

impl Hunks {
    fn add(&mut self, op: DiffOp, ignorable: bool) {
        if let DiffOp::Equal {
            old_index: old,
            new_index: new,
            len,
        } = op
        {
            self.gap = Some(Gap { old, new, len });
            return;
        }
        if let Some(gap) = self.gap.take() {
            let context = gap.len.min(self.context);
            let near = if ignorable {
                gap.len < self.context
            } else {
                gap.len <= self.context * 2
            };
            if !self.open.is_empty() && near {
                self.open.push_back(gap.part(gap.len, false));
            } else {
                if !self.open.is_empty() {
                    self.open.push_back(gap.part(context, false));
                    self.close();
                }
                self.open.push_back(gap.part(context, true));
            }
        }
        self.open.push_back((op, ignorable));
        self.wanted |= !ignorable;
    }

    /// The hunks, once every change was added.
    fn finish(mut self) -> VecDeque<Ops> {
        if let Some(gap) = self.gap.take().filter(|_| !self.open.is_empty()) {
            let context = gap.len.min(self.context);
            self.open.push_back(gap.part(context, false));
        }
        self.close();
        self.done
    }

    fn close(&mut self) {
        let hunk = std::mem::take(&mut self.open);
        if std::mem::take(&mut self.wanted) {
            self.done.push_back(hunk);
        }
    }
}

/// Compare two whole inputs, handing the host its turn between slices of
/// the work.
async fn compare(
    config: Arc<Config>,
    mut ignore: Vec<Regex>,
    inputs: [Vec<u8>; 2],
    records: [Vec<usize>; 2],
    mut held: Held,
) -> Result<Compared, StreamError> {
    let mut pace = Pace::default();
    let binary = !config.text
        && inputs
            .iter()
            .any(|bytes| bytes[..bytes.len().min(BINARY_PROBE_BYTES)].contains(&0));
    let mut found = Compared {
        inputs,
        records,
        binary,
        equal: true,
        ops: VecDeque::new(),
        hunks: VecDeque::new(),
    };
    if binary {
        found.equal = same(&found.inputs[0], &found.inputs[1], &mut pace).await;
        return Ok(found);
    }
    let lines = [0, 1].map(|input| Lines {
        bytes: &found.inputs[input],
        ends: &found.records[input],
    });
    let ops = changes(&config, lines, &mut held, &mut pace).await?;
    let most = lines[0].len().max(lines[1].len());
    let mut hunks = Hunks {
        context: config.context.min(most),
        ..Hunks::default()
    };
    let mut budget = STEPS;
    for op in ops {
        pace.spend(1).await;
        let change = op.tag() != DiffTag::Equal;
        let mut ignorable = change && (config.ignore_blank_lines || !ignore.is_empty());
        if ignorable {
            let old = op.old_range().map(|line| lines[0].line(line));
            for line in old.chain(op.new_range().map(|line| lines[1].line(line))) {
                ignorable = set_aside(&config, &mut ignore, line, &mut budget, &mut pace).await;
                if !ignorable {
                    break;
                }
                pace.spend(1).await;
            }
        }
        let wanted = change && !ignorable;
        found.equal &= !wanted;
        if config.brief && wanted {
            break;
        }
        match config.mode {
            Mode::Unified | Mode::Context => hunks.add(op, ignorable),
            Mode::Sides | Mode::Merged => found.ops.push_back((op, ignorable)),
            Mode::Ed if wanted => found.ops.push_front((op, false)),
            Mode::Normal | Mode::Rcs if wanted => found.ops.push_back((op, false)),
            _ => {}
        }
    }
    found.hunks = hunks.finish();
    Ok(found)
}

/// How a printed line that lacks its newline ends: with the marker after a
/// newline, with a newline alone, or as it is.
#[derive(Clone, Copy, PartialEq)]
enum Ending {
    Marker,
    Newline,
    Bare,
}

enum Piece {
    Text(Cow<'static, [u8]>, usize),
    Range {
        input: usize,
        bytes: Range<usize>,
    },
    /// A line's text as `-t` writes it after `prefix`, a part per step,
    /// `column` where the last one stopped.
    Expand {
        input: usize,
        bytes: Range<usize>,
        column: usize,
        prefix: &'static [u8],
    },
    /// One side of a context hunk, the lines of one operation per step.
    Side {
        hunk: Arc<Ops>,
        at: usize,
        input: usize,
    },
    Rows {
        input: usize,
        lines: Range<usize>,
        prefix: &'static [u8],
        ending: Ending,
        ed: bool,
    },
    /// One side-by-side row per step, the lines still to print paired.
    Sides(Stretch),
    /// One line per step, written by a merged output's line format: the
    /// old lines' at 0, the new lines' at 1, the unchanged lines' at 2.
    Formatted {
        input: usize,
        lines: Range<usize>,
        format: usize,
    },
    /// One byte, `count` times over.
    Fill {
        byte: u8,
        count: usize,
    },
}

/// Lines of each side that go together: what one change takes out and puts
/// in, or what is common, lines neither side changes and the changes `-B` and
/// `-I` set aside among them.
struct Stretch {
    old: Range<usize>,
    new: Range<usize>,
    common: bool,
}

impl From<Part> for Piece {
    fn from(part: Part) -> Self {
        match part {
            Part::Text(text) => Piece::Text(text.into(), 0),
            Part::Fill { byte, count } => Piece::Fill { byte, count },
            Part::Range { input, bytes } => Piece::Range { input, bytes },
            Part::Expand { input, bytes } => Piece::Expand {
                input,
                bytes,
                column: 0,
                prefix: b"",
            },
            Part::Lines {
                input,
                lines,
                format,
            } => Piece::Formatted {
                input,
                lines,
                format,
            },
        }
    }
}

fn address(range: std::ops::Range<usize>) -> String {
    if range.is_empty() {
        range.start.to_string()
    } else if range.len() == 1 {
        (range.start + 1).to_string()
    } else {
        format!("{},{}", range.start + 1, range.end)
    }
}

/// Part of a line's text as `-t` writes it, added to `row`; the column it
/// ends at, `column` being where it starts. Each tab is spaced out to the
/// next stop, one every `tab` columns, its blanks a fill where they are
/// many. Only a printable ASCII byte moves the column, any other byte
/// staying put in every locale; a backspace steps back, or goes unwritten
/// at the start; a carriage return starts over, the line's `prefix` again
/// when more of the line follows, as it does the part when `more` is set.
fn expand(
    row: &mut merged::Row,
    text: &[u8],
    more: bool,
    prefix: &[u8],
    tab: usize,
    mut column: usize,
) -> usize {
    for (at, &byte) in text.iter().enumerate() {
        match byte {
            b'\t' => {
                let spaces = tab - column % tab;
                row.blanks(spaces);
                column += spaces;
            }
            b'\r' => {
                row.text(&[byte]);
                column = 0;
                if more || at + 1 < text.len() {
                    row.text(prefix);
                }
            }
            0x08 => {
                if column > 0 {
                    column -= 1;
                    row.text(&[byte]);
                }
            }
            _ => {
                column += usize::from((0x20..0x7f).contains(&byte));
                row.text(&[byte]);
            }
        }
    }
    column
}

/// The lines of one input an operation covers.
fn side_lines(op: &DiffOp, input: usize) -> Range<usize> {
    if input == 0 {
        op.old_range()
    } else {
        op.new_range()
    }
}

/// Line `index` of `input`, its newline kept.
fn record<'a>(
    inputs: &'a [Vec<u8>; 2],
    records: &[Vec<usize>; 2],
    input: usize,
    index: usize,
) -> &'a [u8] {
    &inputs[input][records[input][index]..records[input][index + 1]]
}

impl Diff {
    fn line(&self, input: usize, index: usize) -> &[u8] {
        record(&self.inputs, &self.records, input, index)
    }

    /// The old line a hunk starting at `start` names: the last one before
    /// it that a pattern matches, read back to where the last search
    /// stopped, else the one found before. Paused when the steps run out,
    /// and the same call picks the search back up.
    fn function(&mut self, start: usize) -> Step<Option<Vec<u8>>> {
        let Self {
            functions,
            inputs,
            records,
            scanned,
            found,
            searching,
            pattern,
            ..
        } = self;
        if functions.is_empty() {
            return Step::Done(None);
        }
        let mut budget = STEPS;
        let mut index = searching.take().unwrap_or(start);
        'lines: while index > *scanned {
            let line = record(inputs, records, 0, index - 1);
            let text = line.strip_suffix(b"\n").unwrap_or(line);
            while let Some(regex) = functions.get_mut(*pattern) {
                match regex.matches(text, 0, text.len(), &mut budget) {
                    Step::Paused => {
                        *searching = Some(index);
                        return Step::Paused;
                    }
                    Step::Done(true) => {
                        *pattern = 0;
                        *found = Some(index - 1);
                        break 'lines;
                    }
                    Step::Done(false) => *pattern += 1,
                }
            }
            *pattern = 0;
            index -= 1;
        }
        *scanned = (*scanned).max(start);
        let Some(found) = *found else {
            return Step::Done(None);
        };
        let line = record(inputs, records, 0, found);
        let text = line.strip_suffix(b"\n").unwrap_or(line);
        let text = &text[..text.len().min(FUNCTION_BYTES)];
        let kept = text
            .iter()
            .rposition(|b| !b.is_ascii_whitespace())
            .map_or(0, |i| i + 1);
        Step::Done(Some(text[..kept].to_vec()))
    }

    /// Go on from what the comparison found: the status, and what is left to
    /// print.
    fn compared(&mut self, found: Compared) {
        self.inputs = found.inputs;
        self.records = found.records;
        self.equal = found.equal;
        self.binary = found.binary;
        self.status = if self.equal { 0 } else { 1 };
        let (mode, brief) = (self.config.mode, self.config.brief);
        if found.binary {
            if !self.equal && !brief {
                let (old, new) = (&self.config.old_label, &self.config.new_label);
                self.text([b"Binary files ", &old[..], b" and ", new, b" differ\n"].concat());
            }
            self.release_inputs();
            return;
        }
        if mode == Mode::Ed {
            for (bytes, label) in [
                (&self.inputs[0], &self.config.old_label),
                (&self.inputs[1], &self.config.new_label),
            ] {
                if !bytes.is_empty() && !bytes.ends_with(b"\n") {
                    self.stderr.extend_from_slice(b"diff: ");
                    self.stderr.extend_from_slice(label);
                    self.stderr
                        .extend_from_slice(b": No newline at end of file\n\n");
                    self.status = 2;
                }
            }
        }
        let whole = matches!(mode, Mode::Sides | Mode::Merged);
        if brief || (self.equal && !whole) {
            self.release_inputs();
            return;
        }
        self.ops = found.ops;
        self.hunks = found.hunks;
        if matches!(mode, Mode::Unified | Mode::Context) {
            let marks: [&[u8]; 2] = if mode == Mode::Unified {
                [b"--- ", b"+++ "]
            } else {
                [b"*** ", b"--- "]
            };
            let config = self.config.clone();
            for (mark, header, label) in [
                (marks[0], &config.old_header, &config.old_label),
                (marks[1], &config.new_header, &config.new_label),
            ] {
                let named = if header.is_empty() { label } else { header };
                self.text([mark, named, b"\n"].concat());
            }
        }
        if mode == Mode::Sides {
            self.layout = Layout::with_tab(
                self.layout.width,
                if self.config.expand_tabs {
                    1
                } else {
                    self.config.tab_stop()
                },
            );
        }
    }

    fn release_inputs(&mut self) {
        self.inputs = [Vec::new(), Vec::new()];
        self.records = [Vec::new(), Vec::new()];
    }

    fn text(&mut self, bytes: impl Into<Cow<'static, [u8]>>) {
        self.pieces.push_back(Piece::Text(bytes.into(), 0));
    }

    fn rows(&mut self, input: usize, lines: Range<usize>, prefix: &'static [u8], ending: Ending) {
        if !lines.is_empty() {
            self.pieces.push_back(Piece::Rows {
                input,
                lines,
                prefix,
                ending,
                ed: false,
            });
        }
    }

    /// The prefix a line takes, `-T` turning the space that ends it into a
    /// tab (a unified context line's lone space becoming the tab).
    fn prefix(&self, plain: &'static [u8]) -> &'static [u8] {
        if !self.config.initial_tab {
            return plain;
        }
        match plain {
            b"< " => b"<\t",
            b"> " => b">\t",
            b" " => b"\t",
            b"-" => b"-\t",
            b"+" => b"+\t",
            b"  " => b" \t",
            b"- " => b"-\t",
            b"+ " => b"+\t",
            b"! " => b"!\t",
            other => other,
        }
    }

    fn prepare(&mut self) {
        if self.ops.is_empty() {
            if let Some(start) = self.hunks.front().map(|hunk| hunk[0].0.old_range().start) {
                let Step::Done(function) = self.function(start) else {
                    self.paused = true;
                    return;
                };
                let hunk = self.hunks.pop_front().expect("a hunk is queued");
                let suffix = function.map(|text| [b" ".as_slice(), &text].concat());
                let ends = [hunk[0].0, hunk[hunk.len() - 1].0];
                if self.config.mode == Mode::Context {
                    self.context_hunk(hunk, ends, suffix.unwrap_or_default());
                    return;
                }
                let header = format!("{}", UnifiedHunkHeader::new(&ends)).into_bytes();
                self.text([header, suffix.unwrap_or_default(), b"\n".to_vec()].concat());
                self.ops = hunk;
                return;
            }
        }
        if matches!(self.config.mode, Mode::Sides | Mode::Merged) {
            if let Some(stretch) = self.stretch() {
                if self.config.mode == Mode::Sides {
                    self.pieces.push_back(Piece::Sides(stretch));
                } else {
                    self.merged_group(stretch);
                }
            }
            return;
        }
        let Some((op, _)) = self.ops.pop_front() else {
            return;
        };
        let a = op.old_range();
        let b = op.new_range();
        if self.config.mode == Mode::Unified {
            if op.tag() == DiffTag::Equal {
                self.rows(0, a, self.prefix(b" "), Ending::Marker);
            } else {
                self.rows(0, a, self.prefix(b"-"), Ending::Marker);
                self.rows(1, b, self.prefix(b"+"), Ending::Marker);
            }
            return;
        }
        if self.config.mode == Mode::Rcs {
            if !a.is_empty() {
                self.text(format!("d{} {}\n", a.start + 1, a.len()).into_bytes());
            }
            if !b.is_empty() {
                self.text(format!("a{} {}\n", a.end, b.len()).into_bytes());
                self.rows(1, b, b"", Ending::Bare);
            }
            return;
        }
        let action = if a.is_empty() {
            'a'
        } else if b.is_empty() {
            'd'
        } else {
            'c'
        };
        if self.config.mode == Mode::Normal {
            self.text(
                format!("{}{}{}\n", address(a.clone()), action, address(b.clone())).into_bytes(),
            );
            let both = !a.is_empty() && !b.is_empty();
            self.rows(0, a, self.prefix(b"< "), Ending::Marker);
            if both {
                self.text(b"---\n".as_slice());
            }
            self.rows(1, b, self.prefix(b"> "), Ending::Marker);
        } else {
            self.text(format!("{}{}\n", address(a), action).into_bytes());
            if !b.is_empty() {
                let last = self.line(1, b.end - 1);
                let dot = last == b".\n" || last == b".";
                self.pieces.push_back(Piece::Rows {
                    input: 1,
                    lines: b,
                    prefix: b"",
                    ending: Ending::Newline,
                    ed: true,
                });
                if !dot {
                    self.text(b".\n".as_slice());
                }
            }
        }
    }

    /// The next lines that go together, None once there are none.
    fn stretch(&mut self) -> Option<Stretch> {
        let is_common = |(op, set_aside): &(DiffOp, bool)| op.tag() == DiffTag::Equal || *set_aside;
        let first = self.ops.pop_front()?;
        let common = is_common(&first);
        let (mut old, mut new) = (first.0.old_range(), first.0.new_range());
        while common && self.ops.front().is_some_and(is_common) {
            let (next, _) = self.ops.pop_front()?;
            old.end = next.old_range().end;
            new.end = next.new_range().end;
        }
        Some(Stretch { old, new, common })
    }

    /// One group of a merged output by its group format: the lines one
    /// change takes out, puts in or replaces, or the common ones.
    fn merged_group(&mut self, Stretch { old, new, common }: Stretch) {
        let format = if common {
            2
        } else if new.is_empty() {
            0
        } else if old.is_empty() {
            1
        } else {
            3
        };
        let mut row = merged::Row::default();
        merged::group(&self.formats.groups[format], &old, &new, &mut row);
        self.pieces.extend(row.done().into_iter().map(Piece::from));
    }

    /// One line of a merged output by its line format, queued ahead of
    /// what is already waiting.
    fn formatted(&mut self, input: usize, index: usize, format: usize) {
        let bytes = self.records[input][index]..self.records[input][index + 1];
        let source = &self.inputs[input];
        let newline = source[bytes.clone()].ends_with(b"\n");
        let text = bytes.start..bytes.end - usize::from(newline);
        let mut row = merged::Row::default();
        for item in &self.formats.lines[format] {
            match item {
                merged::LineItem::Text(literal) => row.text(literal),
                merged::LineItem::Line { whole } => {
                    if self.config.expand_tabs {
                        row.expand(input, text.clone());
                    } else {
                        row.range(input, text.clone(), source);
                    }
                    if *whole && newline {
                        row.text(b"\n");
                    }
                }
                merged::LineItem::Number(spec) => spec.write(index + 1, &mut row),
            }
        }
        for part in row.done().into_iter().rev() {
            self.pieces.push_front(part.into());
        }
    }

    /// One hunk in the context format, `ends` its first and last operation:
    /// the old range and its lines when the hunk takes any out, then the new
    /// range and its lines when it puts any in.
    fn context_hunk(&mut self, hunk: Ops, ends: [DiffOp; 2], suffix: Vec<u8>) {
        let hunk = Arc::new(hunk);
        self.text([b"***************".as_slice(), &suffix, b"\n"].concat());
        for (input, mark, tail) in [
            (0, b"*** ".as_slice(), b" ****".as_slice()),
            (1, b"--- ".as_slice(), b" ----".as_slice()),
        ] {
            let [first, last] = ends.map(|op| side_lines(&op, input));
            let range = address(first.start..last.end);
            self.text([mark, range.as_bytes(), tail, b"\n"].concat());
            let changed = hunk
                .iter()
                .any(|(op, _)| op.tag() != DiffTag::Equal && !side_lines(op, input).is_empty());
            if changed {
                self.pieces.push_back(Piece::Side {
                    hunk: hunk.clone(),
                    at: 0,
                    input,
                });
            }
        }
    }

    /// The text of one half of a side-by-side row from column `from`, as
    /// much as fits by `to`, a tab only when more would after it: the column
    /// it ends at. A carriage return starts the half over, and a backspace
    /// goes back a column.
    fn half(&self, text: &[u8], from: usize, to: usize, out: &mut Vec<u8>) -> usize {
        let tab = self.config.tab_stop();
        // Where the text has come to, and where what is printed of it has.
        let (mut at, mut column) = (from, from);
        let mut read = 0;
        let mut goes_back = None;
        // Read as the column fills, so a long line costs only what is shown.
        let units: Box<dyn Iterator<Item = (Option<u32>, &[u8])> + '_> = if self.config.utf8 {
            Box::new(text.utf8_chunks().flat_map(|chunk| {
                let valid = chunk.valid();
                valid
                    .char_indices()
                    .map(move |(at, c)| {
                        let bytes = &valid.as_bytes()[at..at + c.len_utf8()];
                        (Some(u32::from(c)), bytes)
                    })
                    .chain(chunk.invalid().chunks(1).map(|byte| (None, byte)))
            }))
        } else {
            Box::new(text.chunks(1).map(|byte| (Some(u32::from(byte[0])), byte)))
        };
        for (cp, bytes) in units {
            read += bytes.len();
            match bytes {
                b"\t" => {
                    let next = from + ((at - from) / tab + 1) * tab;
                    if self.config.expand_tabs && at == column {
                        out.resize(out.len() + next.min(to) - column, b' ');
                        column = next.min(to);
                    } else if at == column && next < to {
                        out.push(b'\t');
                        column = next;
                    }
                    at = next;
                }
                b"\r" => {
                    out.push(b'\r');
                    self.pad(0, from, out);
                    (at, column) = (from, from);
                }
                b"\x08" if at > from => {
                    at -= 1;
                    if at < column {
                        out.push(8);
                        column = at;
                    } else if at < to {
                        out.resize(out.len() + at - column, b' ');
                        column = at;
                    }
                }
                b"\x08" => {}
                _ => {
                    let width = match cp {
                        Some(cp) if cp < 0x80 || self.config.utf8 => char_width(cp) as usize,
                        _ => 0,
                    };
                    // Of what takes no column, only a character that is no
                    // space shows once the half is full.
                    let shows = width > 0 || cp.is_some() && !matches!(bytes, b"\x0b" | b"\x0c");
                    at += width;
                    if at < to || at == to && shows {
                        out.extend_from_slice(bytes);
                        column = at;
                    }
                }
            }
            // Nothing past the half shows, but for what goes back into it.
            if at > to
                && !*goes_back
                    .get_or_insert_with(|| memchr::memchr2(b'\r', 8, &text[read..]).is_some())
            {
                break;
            }
        }
        column
    }

    /// Padding from column `from` to `to`: tabs to each stop on the way,
    /// then blanks; blanks alone under `-t`.
    fn pad(&self, from: usize, to: usize, out: &mut Vec<u8>) {
        let mut column = from;
        if !self.config.expand_tabs {
            let tab = self.config.tab_stop();
            while (column / tab + 1) * tab <= to {
                out.push(b'\t');
                column = (column / tab + 1) * tab;
            }
        }
        out.resize(out.len() + to.saturating_sub(column), b' ');
    }

    /// One side-by-side row: the old line, the gutter's mark and the new
    /// line, either one absent; it ends with a newline when either line
    /// has one.
    fn side_row(&self, left: Option<&[u8]>, mark: u8, right: Option<&[u8]>) -> Vec<u8> {
        let layout = &self.layout;
        let mut out = Vec::new();
        let mut column = 0;
        if let Some(line) = left {
            let text = line.strip_suffix(b"\n").unwrap_or(line);
            column = self.half(text, 0, layout.half, &mut out);
        }
        if mark == b' ' && self.config.left_column {
            self.pad(column, layout.mark, &mut out);
            out.push(b'(');
            if left.is_some_and(|line| line.ends_with(b"\n")) {
                out.push(b'\n');
            }
            return out;
        }
        if mark != b' ' {
            self.pad(column, layout.mark, &mut out);
            out.push(mark);
            column = layout.mark + 1;
        }
        let right_text = right.map(|line| line.strip_suffix(b"\n").unwrap_or(line));
        if let Some(text) = right_text.filter(|text| !text.is_empty()) {
            self.pad(column, layout.right, &mut out);
            self.half(text, layout.right, layout.right + layout.half, &mut out);
        }
        if [left, right]
            .into_iter()
            .flatten()
            .any(|line| line.ends_with(b"\n"))
        {
            out.push(b'\n');
        }
        out
    }

    /// The next row of lines side by side, None once none is left.
    fn side(&self, stretch: &mut Stretch) -> Option<Vec<u8>> {
        let common = stretch.common;
        let left = stretch.old.next().map(|at| self.line(0, at));
        let right = stretch.new.next().map(|at| self.line(1, at));
        if left.is_none() && right.is_none() {
            return None;
        }
        // Nor is a common line the right alone has printed under
        // `--left-column`.
        if common && (self.config.suppress_common || self.config.left_column && left.is_none()) {
            return Some(Vec::new());
        }
        let mark = match (left, right) {
            (Some(_), Some(_)) if common => b' ',
            (Some(l), Some(r)) => match (l.ends_with(b"\n"), r.ends_with(b"\n")) {
                (false, true) => b'\\',
                (true, false) => b'/',
                _ => b'|',
            },
            (Some(_), None) if common => b'(',
            (None, Some(_)) if common => b')',
            (Some(_), None) => b'<',
            _ => b'>',
        };
        Some(self.side_row(left, mark, right))
    }

    fn render(&mut self, out: &mut Vec<u8>) {
        let end = out.len() + WINDOW;
        let mut steps = 0;
        while out.len() < end && self.busy() && steps < 4096 {
            steps += 1;
            let Some(piece) = self.pieces.pop_front() else {
                self.prepare();
                if std::mem::take(&mut self.paused) {
                    return;
                }
                continue;
            };
            match piece {
                Piece::Text(bytes, at) => {
                    let to = bytes.len().min(at + end - out.len());
                    out.extend_from_slice(&bytes[at..to]);
                    if to < bytes.len() {
                        self.pieces.push_front(Piece::Text(bytes, to));
                    }
                }
                Piece::Range { input, mut bytes } => {
                    let to = bytes.end.min(bytes.start + end - out.len());
                    out.extend_from_slice(&self.inputs[input][bytes.start..to]);
                    bytes.start = to;
                    if !bytes.is_empty() {
                        self.pieces.push_front(Piece::Range { input, bytes });
                    }
                }
                Piece::Expand {
                    input,
                    mut bytes,
                    column,
                    prefix,
                } => {
                    let to = bytes.end.min(bytes.start + PART);
                    let mut row = merged::Row::default();
                    let text = &self.inputs[input][bytes.start..to];
                    let tab = self.config.tab_stop();
                    let column = expand(&mut row, text, to < bytes.end, prefix, tab, column);
                    bytes.start = to;
                    if !bytes.is_empty() {
                        self.pieces.push_front(Piece::Expand {
                            input,
                            bytes,
                            column,
                            prefix,
                        });
                    }
                    for part in row.done().into_iter().rev() {
                        self.pieces.push_front(part.into());
                    }
                }
                Piece::Side { hunk, at, input } => {
                    let (op, _) = hunk[at];
                    if at + 1 < hunk.len() {
                        self.pieces.push_front(Piece::Side {
                            hunk,
                            at: at + 1,
                            input,
                        });
                    }
                    let lines = side_lines(&op, input);
                    if !lines.is_empty() {
                        self.pieces.push_front(Piece::Rows {
                            input,
                            lines,
                            prefix: self.prefix(match op.tag() {
                                DiffTag::Equal => b"  ",
                                DiffTag::Delete => b"- ",
                                DiffTag::Insert => b"+ ",
                                DiffTag::Replace => b"! ",
                            }),
                            ending: Ending::Marker,
                            ed: false,
                        });
                    }
                }
                Piece::Fill { byte, count } => {
                    let now = count.min(end - out.len());
                    out.resize(out.len() + now, byte);
                    if now < count {
                        self.pieces.push_front(Piece::Fill {
                            byte,
                            count: count - now,
                        });
                    }
                }
                Piece::Formatted {
                    input,
                    mut lines,
                    format,
                } => {
                    let index = lines.start;
                    lines.start += 1;
                    if !lines.is_empty() {
                        self.pieces.push_front(Piece::Formatted {
                            input,
                            lines,
                            format,
                        });
                    }
                    self.formatted(input, index, format);
                }
                Piece::Sides(mut stretch) => {
                    if let Some(row) = self.side(&mut stretch) {
                        self.pieces.push_front(Piece::Sides(stretch));
                        if !row.is_empty() {
                            self.pieces.push_front(Piece::Text(row.into(), 0));
                        }
                    }
                }
                Piece::Rows {
                    input,
                    mut lines,
                    prefix,
                    ending,
                    ed,
                } => {
                    let bytes =
                        self.records[input][lines.start]..self.records[input][lines.start + 1];
                    let value = &self.inputs[input][bytes.clone()];
                    lines.start += 1;
                    let more = !lines.is_empty();
                    if more {
                        self.pieces.push_front(Piece::Rows {
                            input,
                            lines,
                            prefix,
                            ending,
                            ed,
                        });
                    }
                    if ed && (value == b".\n" || value == b".") {
                        let text = if more {
                            b"..\n.\ns/.//\na\n".as_slice()
                        } else {
                            b"..\n.\ns/.//\n".as_slice()
                        };
                        self.pieces.push_front(Piece::Text(text.into(), 0));
                        continue;
                    }
                    let newline = value.ends_with(b"\n");
                    let tail: &'static [u8] = match (newline, ending) {
                        (true, _) => b"\n",
                        (false, Ending::Marker) => b"\n\\ No newline at end of file\n",
                        (false, Ending::Newline) => b"\n",
                        (false, Ending::Bare) => b"",
                    };
                    self.pieces.push_front(Piece::Text(tail.into(), 0));
                    let text = bytes.start..bytes.end - usize::from(newline);
                    self.pieces.push_front(if self.config.expand_tabs {
                        // Only a normal or context line starts over with
                        // its mark.
                        let unified = self.config.mode == Mode::Unified;
                        Piece::Expand {
                            input,
                            bytes: text,
                            column: 0,
                            prefix: if unified { b"" } else { prefix },
                        }
                    } else {
                        Piece::Range { input, bytes: text }
                    });
                    if !prefix.is_empty() {
                        self.pieces.push_front(Piece::Text(prefix.into(), 0));
                    }
                }
            }
        }
        if !self.busy() {
            self.release_inputs();
        }
    }
}

impl Stream for Diff {
    fn feed(&mut self, _: &[u8], _: &mut Vec<u8>) -> Result<(), StreamError> {
        Err(StreamError::new("use indexed inputs"))
    }
    fn finish(&mut self, _: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.ended != [true, true] {
            return Err(StreamError::new("diff needs both indexed inputs to end"));
        }
        Ok(())
    }
    fn feed_input(
        &mut self,
        index: usize,
        input: &[u8],
        _: &mut Vec<u8>,
    ) -> Result<(), StreamError> {
        indexed(&self.ended, index)?;
        let (bytes, ends) = (&mut self.inputs[index], &mut self.records[index]);
        let (mut rest, strip) = (input, self.config.strip_trailing_cr);
        if strip && input.starts_with(b"\n") && bytes.ends_with(b"\r") {
            bytes.pop();
        }
        let (from, before) = (bytes.len(), ends.len());
        let wanted = from + input.len();
        if wanted > bytes.capacity() {
            bytes.reserve_exact(wanted.max(bytes.capacity() / 4 * 5) - from);
        }
        while strip && let Some(at) = memchr::memmem::find(rest, b"\r\n") {
            bytes.extend_from_slice(&rest[..at]);
            rest = &rest[at + 1..];
        }
        bytes.extend_from_slice(rest);
        ends.extend(memchr::memchr_iter(b'\n', &bytes[from..]).map(|at| from + at + 1));
        self.held
            .add(input.len() + (ends.len() - before) * LINE_TABLES)
    }
    fn end_input(&mut self, index: usize, _: &mut Vec<u8>) -> Result<(), StreamError> {
        indexed(&self.ended, index)?;
        let (bytes, ends) = (&mut self.inputs[index], &mut self.records[index]);
        if self.config.strip_trailing_cr && bytes.ends_with(b"\r") {
            bytes.pop();
        }
        if ends.last() != Some(&bytes.len()) {
            ends.push(bytes.len());
        }
        self.ended[index] = true;
        if self.ended == [true, true] {
            self.comparing = Some(Box::pin(compare(
                self.config.clone(),
                std::mem::take(&mut self.ignore),
                std::mem::take(&mut self.inputs),
                std::mem::take(&mut self.records),
                std::mem::take(&mut self.held),
            )));
        }
        Ok(())
    }
    fn wants(&self) -> Option<usize> {
        (0..2).find(|index| !self.ended[*index])
    }
    fn busy(&self) -> bool {
        self.comparing.is_some()
            || !self.pieces.is_empty()
            || !self.ops.is_empty()
            || !self.hunks.is_empty()
    }
    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if let Some(comparing) = &mut self.comparing {
            let mut context = Context::from_waker(Waker::noop());
            let Poll::Ready(found) = comparing.as_mut().poll(&mut context) else {
                return Ok(());
            };
            self.comparing = None;
            self.compared(found?);
        }
        self.render(out);
        Ok(())
    }
    fn status(&self) -> i32 {
        self.status
    }
    /// `{"outcome": "equal" | "different", "context": N}`, and what the
    /// typed options settled when they were read: `mode`, `tab_size`,
    /// `line_formats` and `group_formats`.
    fn metadata(&self, out: &mut Vec<u8>) {
        let outcome = if self.equal { "equal" } else { "different" };
        let metadata = reported(&self.config, self.checked, outcome, self.binary);
        out.extend_from_slice(metadata.as_bytes());
    }
    fn take_stderr(&mut self, out: &mut Vec<u8>) {
        out.append(&mut self.stderr);
    }
}

/// `-q`: whether two inputs differ, decided as they come. Without an
/// ignore option it is their bytes, matched as each arrives, so neither is
/// held past what the other has reached; with one it is their lines'
/// keys, a line of each at a time, once the start of each shows neither is
/// binary (a binary pair compares bytes). Once they differ, neither is
/// read further.
struct Brief {
    config: Config,
    /// Whether the config's `typed` options were read, which the metadata
    /// then reports.
    checked: bool,
    /// Each input's bytes not yet matched: `held` from `at` on. A side is
    /// compacted only when it is fed, so matching a small read of one
    /// side against a large one of the other costs the small one.
    held: [Vec<u8>; 2],
    at: [usize; 2],
    /// How far into `held` each line is known to have no newline, or
    /// where its newline is, so a long line is searched once.
    searched: [usize; 2],
    ended: [bool; 2],
    /// Whether lines' keys decide, None until the binary probe has run.
    lines: Option<bool>,
    /// The key of the line each input is at, past what both of them hold,
    /// and which of the two are whole.
    keys: [Keys; 2],
    whole: [bool; 2],
    /// Whether a step ended before both were.
    paused: bool,
    differ: Option<bool>,
}

/// Where the line `held` holds from `at` ends: past its newline or, once
/// its input has ended, at its end. The search starts at `searched` and
/// leaves it at the newline, or at the end when there is none.
fn line_end(held: &[u8], at: usize, searched: &mut usize, ended: bool) -> Option<usize> {
    let from = at.max(*searched);
    match memchr::memchr(b'\n', &held[from..]) {
        Some(found) => {
            *searched = from + found;
            Some(from + found + 1)
        }
        None => {
            *searched = held.len();
            (ended && at < held.len()).then_some(held.len())
        }
    }
}

impl Brief {
    fn ready(&self, index: usize) -> bool {
        self.ended[index] || self.held[index].len() >= BINARY_PROBE_BYTES
    }

    /// Go on as far as what is held allows.
    fn settle(&mut self) -> Result<(), StreamError> {
        self.paused = false;
        self.decide();
        Held::default().add(self.held.iter().map(Vec::len).sum())
    }

    fn decide(&mut self) {
        if self.lines.is_none() {
            if !(self.ready(0) && self.ready(1)) {
                return;
            }
            let binary = !self.config.text
                && self
                    .held
                    .iter()
                    .any(|bytes| bytes[..bytes.len().min(BINARY_PROBE_BYTES)].contains(&0));
            self.lines = Some(!binary);
        }
        let differ = if self.lines == Some(true) {
            self.settle_lines()
        } else {
            self.settle_bytes()
        };
        if differ.is_some() {
            self.differ = differ;
            self.held = [Vec::new(), Vec::new()];
            self.keys = Default::default();
            self.at = [0; 2];
        }
    }

    fn rest(&self, index: usize) -> &[u8] {
        &self.held[index][self.at[index]..]
    }

    fn settle_bytes(&mut self) -> Option<bool> {
        let (old, new) = (self.rest(0), self.rest(1));
        let common = old.len().min(new.len());
        if old[..common] != new[..common] {
            return Some(true);
        }
        self.at[0] += common;
        self.at[1] += common;
        match (self.rest(0).is_empty(), self.rest(1).is_empty()) {
            (true, true) if self.ended == [true, true] => Some(false),
            (true, false) if self.ended[0] => Some(true),
            (false, true) if self.ended[1] => Some(true),
            _ => None,
        }
    }

    /// Whether the keys read so far already differ; what both hold is dropped.
    fn parted(&mut self) -> bool {
        let [old, new] = &mut self.keys;
        let both = old.bytes.len().min(new.bytes.len());
        if old.bytes[..both] != new.bytes[..both] {
            return true;
        }
        old.bytes.drain(..both);
        new.bytes.drain(..both);
        (self.whole[0] && !new.bytes.is_empty()) || (self.whole[1] && !old.bytes.is_empty())
    }

    /// Compare the keys of the lines both inputs have whole, a line of each
    /// at a time. After a part of a line that goes on it stops, `paused`.
    fn settle_lines(&mut self) -> Option<bool> {
        loop {
            let [old, new] = [0, 1].map(|index| {
                let (held, ended) = (&self.held[index], self.ended[index]);
                line_end(held, self.at[index], &mut self.searched[index], ended)
            });
            let ends = match (old, new) {
                (Some(old), Some(new)) => [old, new],
                (None, None) if self.ended == [true, true] => return Some(false),
                (None, Some(_)) if self.ended[0] => return Some(true),
                (Some(_), None) if self.ended[1] => return Some(true),
                _ => return None,
            };
            while self.whole != [true; 2] {
                // The one whose key is behind, so that neither runs ahead.
                let behind = self.keys[1].bytes.len() < self.keys[0].bytes.len();
                let index = usize::from(self.whole[0] || (behind && !self.whole[1]));
                let line = &self.held[index][self.at[index]..ends[index]];
                self.whole[index] = self.keys[index].read(line, &self.config);
                if self.parted() {
                    return Some(true);
                }
                if !self.whole[index] {
                    self.paused = true;
                    return None;
                }
            }
            self.whole = [false; 2];
            self.at = ends;
        }
    }
}

impl Stream for Brief {
    fn feed(&mut self, _: &[u8], _: &mut Vec<u8>) -> Result<(), StreamError> {
        Err(StreamError::new("use indexed inputs"))
    }
    fn finish(&mut self, _: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.differ.is_none() {
            return Err(StreamError::new("diff needs both indexed inputs to end"));
        }
        Ok(())
    }
    fn wants(&self) -> Option<usize> {
        if self.differ.is_some() {
            return None;
        }
        let short = |index: usize| match self.lines {
            None => !self.ready(index),
            Some(false) => self.rest(index).is_empty(),
            Some(true) => {
                !self.held[index][self.searched[index].max(self.at[index])..].contains(&b'\n')
            }
        };
        (0..2).find(|index| !self.ended[*index] && short(*index))
    }
    fn feed_input(
        &mut self,
        index: usize,
        input: &[u8],
        _: &mut Vec<u8>,
    ) -> Result<(), StreamError> {
        indexed(&self.ended, index)?;
        if self.differ.is_none() {
            let (held, at) = (&mut self.held[index], self.at[index]);
            held.drain(..at);
            self.searched[index] = self.searched[index].saturating_sub(at);
            self.at[index] = 0;
            held.extend_from_slice(input);
            self.settle()?;
        }
        Ok(())
    }
    fn end_input(&mut self, index: usize, _: &mut Vec<u8>) -> Result<(), StreamError> {
        indexed(&self.ended, index)?;
        self.ended[index] = true;
        if self.differ.is_none() {
            self.settle()?;
        }
        Ok(())
    }
    fn busy(&self) -> bool {
        self.paused
    }
    fn drain(&mut self, _: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.paused {
            self.settle()?;
        }
        Ok(())
    }
    fn status(&self) -> i32 {
        i32::from(self.differ == Some(true))
    }
    /// `{"outcome": "equal" | "different", "context": N}`, and what the
    /// typed options settled, as `Diff` reports them.
    fn metadata(&self, out: &mut Vec<u8>) {
        let outcome = if self.differ == Some(true) {
            "different"
        } else {
            "equal"
        };
        let metadata = reported(&self.config, self.checked, outcome, false);
        out.extend_from_slice(metadata.as_bytes());
    }
}

#[cfg(test)]
mod typed_tests {
    use serde_json::{Value, json};

    const HINT: &str = "\ndiff: Try 'diff --help' for more information.";

    /// What the options settle, read in the order typed, or the refusal.
    fn settled(typed: Value) -> Result<Value, (String, i32)> {
        let config = json!({ "typed": typed }).to_string();
        match crate::open("diff", config.as_bytes()) {
            Ok(stream) => {
                let mut out = Vec::new();
                stream.metadata(&mut out);
                Ok(serde_json::from_slice(&out).expect("json"))
            }
            Err(e) => Err((e.message, e.status)),
        }
    }

    #[test]
    fn a_brief_stream_reports_what_its_typed_options_settled() {
        let config = json!({"typed": [["tabsize", "4"]], "brief": true}).to_string();
        let stream = crate::open("diff", config.as_bytes()).expect("open");
        let mut out = Vec::new();
        stream.metadata(&mut out);
        let read: Value = serde_json::from_slice(&out).expect("json");
        assert_eq!(
            (&read["mode"], &read["tab_size"], &read["outcome"]),
            (&json!("normal"), &json!(4), &json!("equal"))
        );
        let config = json!({"brief": true}).to_string();
        let stream = crate::open("diff", config.as_bytes()).expect("open");
        let mut out = Vec::new();
        stream.metadata(&mut out);
        let read: Value = serde_json::from_slice(&out).expect("json");
        assert_eq!(read, json!({"outcome": "equal", "context": 3}));
    }

    #[test]
    fn a_pattern_is_checked_in_the_locale_the_comparison_reads_it_in() {
        let typed = json!([
            ["ignore_matching_lines", "[\u{c3}\u{aa}-\u{c3}\u{a9}]"],
            ["tabsize", "0"]
        ]);
        let opened = |utf8: bool| {
            let config = json!({"typed": typed, "utf8": utf8}).to_string();
            crate::open("diff", config.as_bytes())
                .map(|_| ())
                .map_err(|e| e.message)
        };
        assert!(
            opened(false)
                .expect_err("refused")
                .contains("invalid tabsize")
        );
        assert!(opened(true).expect_err("refused").starts_with("diff: ["));
    }

    fn refused(typed: Value) -> String {
        let (message, status) = settled(typed).expect_err("a refusal");
        assert_eq!(status, 2);
        message
    }

    #[test]
    fn the_widest_context_typed_wins_and_a_bad_one_is_refused() {
        let context = |typed| settled(typed).map(|settled| settled["context"].clone());
        assert_eq!(
            context(json!([["U", " +5"], ["unified", null], ["U", "1"]])),
            Ok(json!(5))
        );
        assert_eq!(context(json!([["C", ""], ["context", "-0"]])), Ok(json!(0)));
        assert_eq!(
            context(json!([["U", "99999999999999999999999"]])),
            Ok(json!(i64::MAX))
        );
        assert_eq!(context(json!([])), Ok(json!(3)));
        for typed in ["x", "-1", "1 ", "0x1"] {
            assert_eq!(
                refused(json!([["U", "2"], ["U", typed]])),
                format!("diff: invalid context length '{typed}'{HINT}")
            );
        }
    }

    #[test]
    fn a_line_breaking_two_rules_is_refused_for_the_first_typed() {
        let style = format!("diff: conflicting output style options{HINT}");
        let width = format!("diff: invalid width 'x'{HINT}");
        let tab = format!("diff: invalid tabsize 'x'{HINT}");
        let length = format!("diff: invalid context length 'x'{HINT}");
        for (typed, expected) in [
            (json!([["u", null], ["c", null]]), style.as_str()),
            (json!([["u", null], ["normal", null]]), &style),
            (json!([["u", null], ["c", null], ["width", "x"]]), &style),
            (json!([["width", "x"], ["u", null], ["c", null]]), &width),
            (json!([["u", null], ["c", null], ["tabsize", "x"]]), &style),
            (json!([["tabsize", "x"], ["u", null], ["c", null]]), &tab),
            (json!([["tabsize", "x"], ["width", "x"]]), &tab),
            (json!([["width", "x"], ["tabsize", "x"]]), &width),
            (json!([["c", null], ["U", "x"]]), &length),
            (json!([["side_by_side", null], ["C", "x"]]), &length),
            (json!([["u", null], ["c", null], ["U", "x"]]), &style),
            (
                json!([["ifdef", "FOO"], ["u", null], ["width", "x"]]),
                &style,
            ),
            (
                json!([["ifdef", "FOO"], ["width", "x"], ["u", null]]),
                &width,
            ),
            (json!([["U", "1"], ["line_format", "%L"]]), &style),
            (
                json!([["context", null], ["old_group_format", "%<"]]),
                &style,
            ),
            (json!([["side_by_side", null], ["ifdef", "FOO"]]), &style),
            (json!([["rcs", null], ["line_format", "%L"]]), &style),
            (
                json!([
                    ["label", "a"],
                    ["label", "b"],
                    ["label", "c"],
                    ["width", "x"]
                ]),
                "diff: too many file label options",
            ),
            (
                json!([
                    ["width", "x"],
                    ["label", "a"],
                    ["label", "b"],
                    ["label", "c"]
                ]),
                &width,
            ),
        ] {
            assert_eq!(refused(typed.clone()), expected, "{typed}");
        }
    }

    #[test]
    fn each_value_is_checked_as_the_reference_checks_it() {
        for (typed, expected) in [
            (
                json!([["width", "10"], ["width", "20"]]),
                "diff: conflicting width options".to_owned(),
            ),
            (
                json!([["tabsize", "4"], ["tabsize", "8"]]),
                "diff: conflicting tabsize options".to_owned(),
            ),
            (
                json!([["horizon_lines", "x"]]),
                format!("diff: invalid horizon length 'x'{HINT}"),
            ),
            (
                json!([["horizon_lines", ""]]),
                format!("diff: invalid horizon length ''{HINT}"),
            ),
            (
                json!([["color", "bad"]]),
                format!("diff: invalid color 'bad'{HINT}"),
            ),
            (
                json!([["ignore_matching_lines", "\\("]]),
                "diff: \\(: Unmatched ( or \\(".to_owned(),
            ),
            (
                json!([["show_function_line", "\\("]]),
                "diff: \\(: Unmatched ( or \\(".to_owned(),
            ),
            (
                json!([
                    ["starting_file", "a"],
                    ["starting_file", "a"],
                    ["starting_file", "c"]
                ]),
                format!("diff: conflicting -S option value 'c'{HINT}"),
            ),
            (
                json!([["from_file", "x"], ["from_file", "y"]]),
                format!("diff: conflicting --from-file option value 'y'{HINT}"),
            ),
            (
                json!([["to_file", "x"], ["to_file", "y"]]),
                format!("diff: conflicting --to-file option value 'y'{HINT}"),
            ),
        ] {
            assert_eq!(refused(typed.clone()), expected, "{typed}");
        }
        for bad in ["0", "-4", "4x", "", "x"] {
            assert_eq!(
                refused(json!([["tabsize", bad]])),
                format!("diff: invalid tabsize '{bad}'{HINT}")
            );
        }
        for (typed, tab) in [
            (json!([["tabsize", "+4"]]), 4),
            (json!([["tabsize", " 4"], ["tabsize", "04"]]), 4),
            (
                json!([["tabsize", "99999999999999999999"]]),
                (1u64 << 53) - 1,
            ),
            (
                json!([["color", null], ["color", "auto"], ["horizon_lines", "5"]]),
                8,
            ),
            (json!([["from_file", "x"], ["to_file", "y"]]), 8),
        ] {
            assert_eq!(settled(typed.clone()).unwrap()["tab_size"], tab, "{typed}");
        }
    }

    #[test]
    fn a_format_given_twice_must_be_the_same_format() {
        let conflict = |option: &str, value: &str| {
            format!("diff: conflicting {option} option value '{value}'{HINT}")
        };
        for (typed, expected) in [
            (
                json!([["ifdef", "FOO"], ["ifdef", "BAR"]]),
                conflict("-D", "#ifndef BAR\n%<#endif /* ! BAR */\n"),
            ),
            (
                json!([["new_group_format", "X"], ["ifdef", "FOO"]]),
                conflict("-D", "#ifdef FOO\n%>#endif /* FOO */\n"),
            ),
            (
                json!([
                    ["changed_group_format", "X"],
                    ["unchanged_group_format", "Y"],
                    ["ifdef", "FOO"]
                ]),
                conflict("-D", "%="),
            ),
            (
                json!([["changed_group_format", "X"], ["ifdef", "FOO"]]),
                conflict("-D", "#ifndef FOO\n%<#else /* FOO */\n%>#endif /* FOO */\n"),
            ),
            (
                json!([["ifdef", "FOO"], ["old_group_format", "X"]]),
                conflict("--old-group-format", "X"),
            ),
            (
                json!([["ifdef", "FOO"], ["new_group_format", "X"]]),
                conflict("--new-group-format", "X"),
            ),
            (
                json!([["ifdef", "FOO"], ["unchanged_group_format", "X"]]),
                conflict("--unchanged-group-format", "X"),
            ),
            (
                json!([["ifdef", "FOO"], ["changed_group_format", "X"]]),
                conflict("--changed-group-format", "X"),
            ),
            (
                json!([["line_format", "A"], ["line_format", "B"]]),
                conflict("--line-format", "B"),
            ),
            (
                json!([["old_line_format", "-%L"], ["line_format", "%L"]]),
                conflict("--line-format", "%L"),
            ),
            (
                json!([["unchanged_line_format", "U"], ["line_format", "%L"]]),
                conflict("--line-format", "%L"),
            ),
            (
                json!([["line_format", "%L"], ["old_line_format", "-%L"]]),
                conflict("--old-line-format", "-%L"),
            ),
            (
                json!([["line_format", "%L"], ["new_line_format", "N%L"]]),
                conflict("--new-line-format", "N%L"),
            ),
            (
                json!([
                    ["unchanged_line_format", "X"],
                    ["unchanged_line_format", "Y"]
                ]),
                conflict("--unchanged-line-format", "Y"),
            ),
        ] {
            assert_eq!(refused(typed.clone()), expected, "{typed}");
        }
        for typed in [
            json!([["ifdef", "FOO"], ["ifdef", "FOO"]]),
            json!([["ifdef", "FOO"], ["unchanged_group_format", "%="]]),
            json!([["ifdef", "FOO"], ["line_format", "%L"]]),
            json!([["new_line_format", "%L"], ["line_format", "%L"]]),
            json!([["old_line_format", "X"], ["old_line_format", "X"]]),
        ] {
            assert_eq!(settled(typed.clone()).unwrap()["mode"], "merged", "{typed}");
        }
    }

    #[test]
    fn the_options_settle_a_style_and_the_formats_it_writes_by() {
        for (typed, mode) in [
            (json!([]), "normal"),
            (json!([["show_c_function", null]]), "context"),
            (
                json!([["show_c_function", null], ["normal", null]]),
                "normal",
            ),
            (
                json!([["side_by_side", null], ["show_c_function", null]]),
                "sides",
            ),
            (
                json!([["show_c_function", null], ["ifdef", "FOO"]]),
                "merged",
            ),
            (
                json!([["u", null], ["U", "2"], ["unified", "1"]]),
                "unified",
            ),
            (json!([["c", null], ["C", "2"]]), "context"),
            (json!([["ed", null]]), "ed"),
            (json!([["rcs", null]]), "rcs"),
            (json!([["changed_group_format", "X"]]), "merged"),
        ] {
            assert_eq!(settled(typed.clone()).unwrap()["mode"], mode, "{typed}");
        }
        let plain = settled(json!([])).unwrap();
        assert_eq!(plain["line_formats"], json!(["%l\n", "%l\n", "%l\n"]));
        assert_eq!(plain["group_formats"], json!(["%<", "%>", "%=", "%<%>"]));
        let ifdef = settled(json!([["ifdef", "A B"]])).unwrap();
        assert_eq!(
            ifdef["group_formats"],
            json!([
                "#ifndef A B\n%<#endif /* ! A B */\n",
                "#ifdef A B\n%>#endif /* A B */\n",
                "%=",
                "#ifndef A B\n%<#else /* A B */\n%>#endif /* A B */\n",
            ])
        );
        let old = settled(json!([["old_group_format", "%q"]])).unwrap();
        assert_eq!(old["group_formats"], json!(["%q", "%>", "%=", "%q%>"]));
        let lines = settled(json!([["line_format", "%L"]])).unwrap();
        assert_eq!(lines["line_formats"], json!(["%L", "%L", "%L"]));
        let one = settled(json!([["new_line_format", "N%L"]])).unwrap();
        assert_eq!(one["line_formats"], json!(["%l\n", "N%L", "%l\n"]));
    }

    #[test]
    fn an_option_the_engine_does_not_read_is_an_error() {
        let (message, _) = settled(json!([["brief", null]])).expect_err("an error");
        assert_eq!(message, "diff reads no typed option brief");
    }
}

#[cfg(test)]
mod output_tests {
    use serde_json::{Value, json};

    /// What diff writes for two inputs, and its status.
    fn diffed(options: Value, old: &[u8], new: &[u8]) -> (Vec<u8>, i32) {
        let mut stream = crate::open("diff", options.to_string().as_bytes()).unwrap();
        let mut out = Vec::new();
        for (index, input) in [old, new].into_iter().enumerate() {
            stream.feed_input(index, input, &mut out).unwrap();
            stream.end_input(index, &mut out).unwrap();
        }
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
        stream.finish(&mut out).unwrap();
        (out, stream.status())
    }

    fn written(options: Value, old: &str, new: &str) -> (String, i32) {
        let (out, status) = diffed(options, old.as_bytes(), new.as_bytes());
        (String::from_utf8(out).expect("text"), status)
    }

    fn typed(options: Value) -> Value {
        json!({ "typed": options })
    }

    #[test]
    fn ifdef_merges_both_files_under_a_macro() {
        let ifdef = || typed(json!([["ifdef", "FOO"]]));
        for (old, new, expected, status) in [
            (
                "a\nb\n",
                "a\nc\n",
                "a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\n",
                1,
            ),
            (
                "a\nb\n",
                "a\nb\nc\n",
                "a\nb\n#ifdef FOO\nc\n#endif /* FOO */\n",
                1,
            ),
            (
                "a\nb\nc\n",
                "a\nc\n",
                "a\n#ifndef FOO\nb\n#endif /* ! FOO */\nc\n",
                1,
            ),
            ("a\n", "a\n", "a\n", 0),
            ("", "", "", 0),
            ("", "a\n", "#ifdef FOO\na\n#endif /* FOO */\n", 1),
            ("a\n", "", "#ifndef FOO\na\n#endif /* ! FOO */\n", 1),
            (
                "a\nb",
                "a\nc",
                "a\n#ifndef FOO\nb\n#else /* FOO */\nc\n#endif /* FOO */\n",
                1,
            ),
            (
                "a\nb",
                "a\nb\n",
                "a\n#ifndef FOO\nb\n#else /* FOO */\nb\n#endif /* FOO */\n",
                1,
            ),
        ] {
            assert_eq!(
                written(ifdef(), old, new),
                (expected.to_owned(), status),
                "{old:?} {new:?}"
            );
        }
        let name = typed(json!([["ifdef", "N%dn"]]));
        assert_eq!(
            written(name, "a\nb\n", "a\nc\n").0,
            "a\n#ifndef N1\nb\n#else /* N1 */\nc\n#endif /* N1 */\n"
        );
    }

    #[test]
    fn a_line_is_written_by_the_format_of_its_kind() {
        for (options, old, new, expected) in [
            (
                json!([["line_format", "%L"]]),
                "a\nb\n",
                "a\nc\n",
                "a\nb\nc\n",
            ),
            (
                json!([["line_format", "[%l]%%\\n"]]),
                "a\nb\n",
                "a\nc\n",
                "[a]%\\n[b]%\\n[c]%\\n",
            ),
            (
                json!([
                    ["old_line_format", "-%L"],
                    ["new_line_format", "+%L"],
                    ["unchanged_line_format", " %L"]
                ]),
                "a\nb\n",
                "a\nc\n",
                " a\n-b\n+c\n",
            ),
            (
                json!([["new_line_format", "N:%L"]]),
                "a\nb\n",
                "a\nc\n",
                "a\nb\nN:c\n",
            ),
            (
                json!([
                    ["unchanged_line_format", "%dn %L"],
                    ["old_line_format", "%dn< %L"],
                    ["new_line_format", "%dn> %L"]
                ]),
                "x\na\n",
                "a\ny\n",
                "1< x\n2 a\n2> y\n",
            ),
            (
                json!([["line_format", "<%L>"]]),
                "a\nb",
                "a\nc",
                "<a\n><b><c>",
            ),
            (
                json!([["line_format", "<%l>"]]),
                "a\nb",
                "a\nb\n",
                "<a><b><b>",
            ),
            (json!([["line_format", ""]]), "a\nb\n", "a\nc\n", ""),
            (json!([["line_format", "%q%"]]), "a\n", "b\n", "%q%%q%"),
        ] {
            assert_eq!(
                written(typed(options.clone()), old, new).0,
                expected,
                "{options}"
            );
        }
    }

    #[test]
    fn a_group_is_written_by_the_format_of_its_kind() {
        let numbers = "%de %df %dl %dm %dn | %dE %dF %dL %dM %dN\n";
        for (options, old, new, expected) in [
            (
                json!([
                    ["old_group_format", "<%<"],
                    ["new_group_format", ">%>"],
                    ["unchanged_group_format", ""]
                ]),
                "a\nb\n",
                "a\nc\n",
                "<b\n>c\n".to_owned(),
            ),
            (
                json!([
                    ["old_group_format", "OLD %<"],
                    ["new_group_format", "NEW %>"],
                    ["unchanged_group_format", "SAME %="],
                    ["changed_group_format", "CH %<%>"]
                ]),
                "a\nb\nc\n",
                "a\nc\nd\n",
                "SAME a\nOLD b\nSAME c\nNEW d\n".to_owned(),
            ),
            (
                json!([
                    ["changed_group_format", numbers],
                    ["unchanged_group_format", format!("= {numbers}")]
                ]),
                "a\nb\nc\nd\n",
                "a\nX\nY\nZ\nd\n",
                "= 0 1 1 2 1 | 0 1 1 2 1\n1 2 3 4 2 | 1 2 4 5 3\n= 3 4 4 5 1 | 4 5 5 6 1\n"
                    .to_owned(),
            ),
            (
                json!([
                    ["old_group_format", numbers],
                    ["unchanged_group_format", ""]
                ]),
                "a\nb\nc\n",
                "a\nc\n",
                "1 2 2 3 1 | 1 2 1 2 0\n".to_owned(),
            ),
            (
                json!([["new_group_format", numbers]]),
                "",
                "c\n",
                "0 1 0 1 0 | 0 1 1 2 1\n".to_owned(),
            ),
            (
                json!([
                    ["old_line_format", "O%L"],
                    ["new_line_format", "N%L"],
                    ["unchanged_line_format", "U%L"],
                    ["old_group_format", "[%<|%>|%=]"]
                ]),
                "a\nb\nc\n",
                "a\nb\n",
                "Ua\nUb\n[Oc\n||Uc\n]".to_owned(),
            ),
            (
                json!([
                    ["changed_group_format", "<%<><%>>"],
                    ["unchanged_group_format", "=%=="]
                ]),
                "a\nb",
                "a\nc",
                "=a\n=<b\n><c\n>".to_owned(),
            ),
            (
                json!([["old_group_format", "%.0dN|%3.0dN|%05.2dn"]]),
                "a\nb\n",
                "a\n",
                "a\n|   |   01".to_owned(),
            ),
        ] {
            assert_eq!(
                written(typed(options.clone()), old, new).0,
                expected,
                "{options}"
            );
        }
    }

    #[test]
    fn a_change_set_aside_is_part_of_an_unchanged_group() {
        let groups = json!([
            ["old_group_format", "OLD %<"],
            ["new_group_format", "NEW %>"],
            ["unchanged_group_format", "SAME %="],
            ["line_format", "%dn %L"]
        ]);
        let blank = json!({ "typed": groups, "ignore_blank_lines": true });
        assert_eq!(
            written(blank, "a\n\nb\n", "a\nb\n"),
            ("SAME 1 a\n2 \n3 b\n".to_owned(), 0)
        );
        let matched = json!({ "typed": groups, "ignore_lines": ["zz"] });
        assert_eq!(
            written(matched, "a\nzz\nb\n", "a\nb\nc\n"),
            ("SAME 1 a\n2 zz\n3 b\nNEW 3 c\n".to_owned(), 1)
        );
        let sides = json!({
            "typed": [["unchanged_group_format", "%<|%>|%="], ["changed_group_format", ""]],
            "ignore_case": true,
        });
        assert_eq!(
            written(sides, "A\nb\n", "a\nc\n"),
            ("A\n|a\n|A\n".to_owned(), 1)
        );
    }

    // Outputs from diff 3.10 (debian:stable-slim).
    // Each from diff 3.10 (diffutils on debian:stable-slim).
    #[test]
    fn common_lines_pair_up_across_a_change_set_aside() {
        let old = "one\n\ntwo\n#a\nthree\nfour\n\n\nfive\n";
        let new = "one\ntwo\n#b\n#c\nthree\n4\nfive\n\nsix\n";
        let sides = |more: Value| {
            let mut options = json!({"mode": "sides", "widths": ["40"]});
            options
                .as_object_mut()
                .unwrap()
                .extend(more.as_object().unwrap().clone());
            written(options, old, new)
        };
        assert_eq!(
            sides(json!({"ignore_blank_lines": true})).0,
            "one\t\t\tone\n\t\t\ttwo\ntwo\t\t   (\n#a\t\t   |\t#b\n\t\t   >\t#c\n\
             three\t\t\tthree\nfour\t\t   |\t4\n\t\t   <\n\t\t   <\n\
             five\t\t\tfive\n\t\t   >\n\t\t   >\tsix\n"
        );
        assert_eq!(
            sides(json!({"ignore_blank_lines": true, "left_column": true})).0,
            "one\t\t   (\n\t\t   (\ntwo\t\t   (\n#a\t\t   |\t#b\n\t\t   >\t#c\n\
             three\t\t   (\nfour\t\t   |\t4\n\t\t   <\n\t\t   <\n\
             five\t\t   (\n\t\t   >\n\t\t   >\tsix\n"
        );
        assert_eq!(
            sides(json!({"ignore_lines": ["^#"], "left_column": true})).0,
            "one\t\t   (\n\t\t   <\ntwo\t\t   (\n#a\t\t   (\nthree\t\t   (\n\
             four\t\t   |\t4\n\t\t   <\n\t\t   <\nfive\t\t   (\n\
             \t\t   >\n\t\t   >\tsix\n"
        );
        assert_eq!(
            sides(json!({"ignore_lines": ["^#"]})).0,
            "one\t\t\tone\n\t\t   <\ntwo\t\t\ttwo\n#a\t\t\t#b\nthree\t\t\t#c\n\
             \t\t   )\tthree\nfour\t\t   |\t4\n\t\t   <\n\t\t   <\n\
             five\t\t\tfive\n\t\t   >\n\t\t   >\tsix\n"
        );
    }

    #[test]
    fn a_full_half_still_shows_what_takes_no_column() {
        let row = |utf8: bool, width: &str, line: &[u8]| {
            let options = json!({"mode": "sides", "text": true, "utf8": utf8, "widths": [width]});
            diffed(options, &[line, b"\n"].concat(), b"z\n").0
        };
        assert_eq!(
            row(false, "20", b"\x02$2z&l\x02\xec\x88\t"),
            b"\x02$2z&l\x02\xec\x88 |\tz\n"
        );
        assert_eq!(
            row(true, "20", b"\x02$2z&l\x02\xec\x88\t"),
            b"\x02$2z&l\x02 |\tz\n"
        );
        assert_eq!(row(true, "20", b"<Oabx\x07Kab"), b"<Oabx\x07 |\tz\n");
        let decomposed = "口3\u{fefc}e\u{301}9".as_bytes();
        let shown = "口3\u{fefc}e\u{301} |\tz\n".as_bytes();
        assert_eq!(row(true, "20", decomposed), shown);
        assert_eq!(row(false, "20", b"abcdG\x1b\x0c\t"), b"abcdG\x1b |\tz\n");
    }

    #[test]
    fn a_script_that_ignores_something_reports_a_missing_newline_even_in_brief() {
        let brief = |more: Value, old: &[u8], new: &[u8]| {
            let mut options =
                json!({"mode": "ed", "brief": true, "old_label": "a", "new_label": "b"});
            options
                .as_object_mut()
                .unwrap()
                .extend(more.as_object().unwrap().clone());
            let mut stream = crate::open("diff", options.to_string().as_bytes()).unwrap();
            let mut out = Vec::new();
            for (index, input) in [old, new].into_iter().enumerate() {
                stream.feed_input(index, input, &mut out).unwrap();
                stream.end_input(index, &mut out).unwrap();
            }
            while stream.busy() {
                stream.drain(&mut out).unwrap();
            }
            stream.finish(&mut out).unwrap();
            assert!(out.is_empty());
            stream.take_stderr(&mut out);
            (String::from_utf8(out).unwrap(), stream.status())
        };
        let fold = || json!({"ignore_case": true});
        let of = |name: &str| format!("diff: {name}: No newline at end of file\n\n");
        assert_eq!(brief(json!({}), b"x\ny", b"x\nz\n"), (String::new(), 1));
        assert_eq!(brief(fold(), b"x\ny", b"x\nz\n"), (of("a"), 2));
        assert_eq!(brief(fold(), b"x\ny", b"X\nY"), (of("a") + &of("b"), 2));
        assert_eq!(brief(fold(), b"x\nz\n", b"x\n"), (String::new(), 1));
        assert_eq!(brief(fold(), b"x\0y", b"x\ny"), (String::new(), 1));
    }

    #[test]
    fn a_changed_group_format_writes_an_old_or_new_group_left_unset() {
        let both = "<%<|%>>";
        for (options, old, new, expected) in [
            (
                json!([["changed_group_format", "ADDED"]]),
                "a\n",
                "a\nb\n",
                "a\nADDED",
            ),
            (
                json!([["changed_group_format", "GONE"]]),
                "a\nb\n",
                "a\n",
                "a\nGONE",
            ),
            (
                json!([["changed_group_format", "CH"]]),
                "a\nb\n",
                "a\nc\n",
                "a\nCH",
            ),
            (
                json!([
                    ["changed_group_format", "ADDED"],
                    ["new_group_format", "NEW"]
                ]),
                "a\n",
                "a\nb\n",
                "a\nNEW",
            ),
            (
                json!([
                    ["new_group_format", "NEW"],
                    ["changed_group_format", "ADDED"]
                ]),
                "a\n",
                "a\nb\n",
                "a\nNEW",
            ),
            (
                json!([
                    ["changed_group_format", "ADDED"],
                    ["old_group_format", "OLD"]
                ]),
                "a\n",
                "a\nb\n",
                "a\nADDED",
            ),
            (
                json!([["changed_group_format", "ADDED"], ["new_group_format", ""]]),
                "a\n",
                "a\nb\n",
                "a\n",
            ),
            (
                json!([["old_group_format", "OLD"]]),
                "a\nb\n",
                "a\nc\n",
                "a\nOLDc\n",
            ),
            (
                json!([["new_group_format", "NEW"]]),
                "a\nb\n",
                "a\nc\n",
                "a\nb\nNEW",
            ),
            (
                json!([
                    ["unchanged_group_format", "U"],
                    ["changed_group_format", both]
                ]),
                "a\n",
                "a\nb\n",
                "U<|b\n>",
            ),
            (
                json!([["line_format", "L"], ["changed_group_format", "C[%<|%>]"]]),
                "a\n",
                "a\nb\n",
                "LC[|L]",
            ),
        ] {
            assert_eq!(
                written(typed(options.clone()), old, new).0,
                expected,
                "{options}"
            );
        }
    }

    // Output from diff 3.10 (debian:stable-slim).
    #[test]
    fn minimal_searches_a_large_comparison_whole() {
        let run = "r\n".repeat(1 << 16);
        let (old, new) = (format!("{run}A\n"), format!("A\n{run}"));
        let (out, status) = written(json!({"minimal": true}), &old, &new);
        assert_eq!((out.as_str(), status), ("0a1\n> A\n65537d65537\n< A\n", 1));
        let (pinned, _) = written(json!({}), &old, &new);
        assert!(pinned.len() > out.len());
    }

    #[test]
    fn a_line_of_tabs_is_spaced_out_a_window_at_a_time() {
        let tabs = 2048;
        let old = format!("{}x\n", "\t".repeat(tabs));
        for options in [
            json!({"expand_tabs": true, "tab_size": 1 << 16}),
            json!({
                "mode": "merged",
                "line_formats": ["%L", "%L", "%L"],
                "group_formats": ["%<", "%>", "%=", "%<%>"],
                "expand_tabs": true,
                "tab_size": 1 << 16,
            }),
        ] {
            let mut stream = crate::open("diff", options.to_string().as_bytes()).unwrap();
            let mut out = Vec::new();
            for (index, input) in [old.as_bytes(), b"y\n"].into_iter().enumerate() {
                stream.feed_input(index, input, &mut out).unwrap();
                stream.end_input(index, &mut out).unwrap();
            }
            let (mut blanks, mut rest, mut widest) = (0usize, Vec::new(), out.len());
            while stream.busy() {
                out.clear();
                stream.drain(&mut out).unwrap();
                widest = widest.max(out.len());
                blanks += out.iter().filter(|&&byte| byte == b' ').count();
                rest.extend(out.iter().filter(|&&byte| byte != b' '));
            }
            assert!(
                widest <= super::WINDOW,
                "{options}: a step wrote {widest} bytes"
            );
            let spaced = tabs << 16;
            let marks = blanks - spaced;
            assert!(marks <= 2, "{options}: {blanks} blanks");
            assert!(
                String::from_utf8(rest).unwrap().contains("x\n"),
                "{options}"
            );
        }
    }

    // Output from diff 3.10 (debian:stable-slim).
    #[test]
    fn a_carriage_return_repeats_the_mark_but_in_a_unified_line() {
        for (mode, want) in [
            ("normal", "1c1\n< a\r< b  c\n---\n> A\r> b  c\n"),
            (
                "context",
                "*** a\n--- b\n***************\n*** 1 ****\n! a\r! b  c\n--- 1 ----\n! A\r! b  c\n",
            ),
            ("unified", "--- a\n+++ b\n@@ -1 +1 @@\n-a\rb  c\n+A\rb  c\n"),
        ] {
            let options = json!({"mode": mode, "expand_tabs": true, "tab_size": 3});
            assert_eq!(
                written(options, "a\rb\tc\n", "A\rb\tc\n"),
                (want.to_owned(), 1),
                "{mode}"
            );
        }
    }

    #[test]
    fn a_pair_takes_the_formats_already_settled() {
        let options = json!({
            "mode": "merged",
            "line_formats": ["-%L", "+%L", " %L"],
            "group_formats": ["%<", "%>", "%=", "%<%>"],
            "expand_tabs": true,
            "tab_size": 3,
        });
        assert_eq!(
            written(options, "a\tb\n", "a\tc\n"),
            ("-a  b\n+a  c\n".to_owned(), 1)
        );
    }

    #[test]
    fn a_long_line_and_a_wide_field_come_out_whole() {
        let long = "x".repeat(70_000);
        let old = format!("{long}\n");
        let options = typed(json!([["line_format", "%7dn:%L"]]));
        let (out, status) = written(options, &old, "y\n");
        assert_eq!(status, 1);
        assert_eq!(out, format!("      1:{long}\n      1:y\n"));
        let wide = typed(json!([["line_format", "%70000dn|%-70000dn|%.70000dn\n"]]));
        let (out, _) = written(wide, "a\n", "a\n");
        let blanks = " ".repeat(69_999);
        let zeros = "0".repeat(69_999);
        assert_eq!(out, format!("{blanks}1|1{blanks}|{zeros}1\n"));
    }

    #[test]
    fn a_width_or_precision_past_int_writes_nothing() {
        // Lines from diffutils 3.10 (debian:stable-slim).
        for format in [
            "[%2147483648dn]%L",
            "[%.2147483648dn]%L",
            "[%-2147483648dn]%L",
        ] {
            let options = json!({"mode": "merged", "line_formats": [format, format, format]});
            assert_eq!(
                written(options, "a\n", "b\n"),
                ("[]a\n[]b\n".to_owned(), 1),
                "{format}"
            );
        }
    }

    #[test]
    fn tab_stops_come_every_tab_size_columns() {
        let lines = ("a\tb\n", "a\tc\n");
        for (options, expected) in [
            (
                json!({"expand_tabs": true, "tab_size": 4}),
                "1c1\n< a   b\n---\n> a   c\n",
            ),
            (
                json!({"expand_tabs": true, "tab_size": 1}),
                "1c1\n< a b\n---\n> a c\n",
            ),
            (json!({"tab_size": 4}), "1c1\n< a\tb\n---\n> a\tc\n"),
            (
                json!({"mode": "sides", "widths": ["30"], "tab_size": 3}),
                "a\tb\t\t\t  |\ta\tc\n",
            ),
            (
                json!({"mode": "sides", "widths": ["31"], "tab_size": 3}),
                "a\tb\t\t\t\t|\ta\tc\n",
            ),
            (
                json!({"mode": "sides", "widths": ["40"], "tab_size": 5}),
                "a\tb\t\t   |\ta\tc\n",
            ),
            (
                json!({"mode": "sides", "widths": ["30"], "tab_size": 3, "expand_tabs": true}),
                "a  b          |  a  c\n",
            ),
        ] {
            assert_eq!(
                written(options.clone(), lines.0, lines.1).0,
                expected,
                "{options}"
            );
        }
        let wide = ("a\tb\tcdefghijkl\n", "a\tb\tcdefghijkl\nz\n");
        for (options, expected) in [
            (
                json!({"mode": "sides", "widths": ["24"], "tab_size": 4}),
                "a\tb\tc\ta\tb\tc\n\t\t  >\tz\n",
            ),
            (
                json!({"mode": "sides", "widths": ["24"], "tab_size": 4, "expand_tabs": true}),
                "a   b   cd    a   b   cd\n           >  z\n",
            ),
        ] {
            assert_eq!(
                written(options.clone(), wide.0, wide.1).0,
                expected,
                "{options}"
            );
        }
        let (out, _) = written(json!({"tab_size": 0, "expand_tabs": true}), "\t\n", "x\n");
        assert_eq!(out, "1c1\n<  \n---\n> x\n");
    }

    #[test]
    fn tab_expansion_is_set_aside_at_any_tab_size() {
        let equal = |options: Value, old: &str, new: &str| written(options, old, new).1 == 0;
        let tabs = |size: usize| json!({"ignore_tab_expansion": true, "tab_size": size});
        assert!(equal(tabs(4), "a\tb\n", "a   b\n"));
        assert!(!equal(tabs(4), "a\tb\n", "a       b\n"));
        assert!(equal(tabs(8), "a\tb\n", "a       b\n"));
        assert!(equal(tabs(3), "a\tb\n", "a  b\n"));
        assert!(equal(tabs(4), "ab\tc\n", "ab  c\n"));
        let blanks = |count: usize| format!("a{}b\n", " ".repeat(count));
        assert!(equal(tabs(100), "a\tb\n", &blanks(99)));
        assert!(!equal(tabs(100), "a\tb\n", &blanks(98)));
        assert!(equal(tabs(1 << 16), "a\tb\n", &blanks((1 << 16) - 1)));
        // Lines from diffutils 3.10 (debian:stable-slim): -E compares at the
        // size typed, past the widest stop output is laid out to.
        assert!(!equal(tabs(70_000), "a\tb\n", &blanks((1 << 16) - 1)));
        assert!(equal(tabs(70_000), "a\tb\n", &blanks(69_999)));
        let huge =
            json!({"typed": [["tabsize", "99999999999999999999"]], "ignore_tab_expansion": true});
        assert!(equal(huge.clone(), "a\t\tb\n", "a\t\tb\n"));
        assert!(!equal(huge, "a\tb\n", "a\t\tb\n"));
        assert!(equal(tabs(100), &blanks(105), "a \t      b\n"));
        assert!(!equal(tabs(100), &blanks(70), &blanks(71)));
        assert!(equal(tabs(8), &blanks(70), &blanks(70)));
        let trailing = json!({
            "ignore_tab_expansion": true,
            "ignore_trailing_space": true,
            "tab_size": 100,
        });
        assert!(equal(trailing.clone(), "x\t\n", "x\n"));
        assert!(equal(trailing.clone(), "x\t\r\n", "x \n"));
        assert!(!equal(trailing, "x\ty\n", "x y\n"));
    }
}

#[cfg(test)]
mod brief_tests {
    use serde_json::{Value, json};

    /// Run `-q` over two inputs fed `chunk` bytes at a time as the stream
    /// asks: the outcome, the status and how much of each input it read.
    fn brief(options: Value, inputs: [&[u8]; 2], chunk: usize) -> (String, i32, [usize; 2]) {
        let mut config = json!({ "brief": true });
        config
            .as_object_mut()
            .unwrap()
            .extend(options.as_object().unwrap().clone());
        let mut stream = crate::open("diff", config.to_string().as_bytes()).unwrap();
        let mut fed = [0; 2];
        let mut ended = [false; 2];
        let mut out = Vec::new();
        while let Some(index) = stream.wants() {
            assert!(!ended[index]);
            if fed[index] == inputs[index].len() {
                stream.end_input(index, &mut out).unwrap();
                ended[index] = true;
            } else {
                let end = (fed[index] + chunk).min(inputs[index].len());
                stream
                    .feed_input(index, &inputs[index][fed[index]..end], &mut out)
                    .unwrap();
                fed[index] = end;
            }
            while stream.busy() {
                stream.drain(&mut out).unwrap();
            }
        }
        stream.finish(&mut out).unwrap();
        assert!(out.is_empty() && !stream.busy());
        let mut metadata = Vec::new();
        stream.metadata(&mut metadata);
        let outcome: Value = serde_json::from_slice(&metadata).unwrap();
        (
            outcome["outcome"].as_str().unwrap().to_owned(),
            stream.status(),
            fed,
        )
    }

    #[test]
    fn bytes_decide_without_an_ignore_option() {
        let cases: [(&[u8], &[u8], &str); 6] = [
            (b"", b"", "equal"),
            (b"a\nb\n", b"a\nb\n", "equal"),
            (b"a\nb\n", b"a\nc\n", "different"),
            (b"a\nb\n", b"a\nb\nc\n", "different"),
            (b"a\nb\nc\n", b"a\nb\n", "different"),
            (b"a\0b\n", b"a\0c\n", "different"),
        ];
        for (old, new, outcome) in cases {
            for chunk in [1, 3, 64] {
                let (got, status, _) = brief(json!({}), [old, new], chunk);
                assert_eq!(
                    (got.as_str(), status),
                    (outcome, i32::from(outcome != "equal"))
                );
            }
        }
        // As diffutils 3.10 compares under -q, ed's output style aside.
        let ed = brief(json!({"mode": "ed"}), [b"a", b"a\n"], 1);
        assert_eq!((ed.0.as_str(), ed.1), ("different", 1));
    }

    #[test]
    fn a_long_line_is_searched_once_as_it_comes() {
        let old = [vec![b'a'; 1 << 21], b"\nb\n".to_vec()].concat();
        let new = old.to_ascii_uppercase();
        let (outcome, _, _) = brief(json!({"ignore_case": true}), [&old, &new], 16);
        assert_eq!(outcome, "equal");
    }

    #[test]
    fn a_difference_stops_reading_both_inputs() {
        let old = vec![b'x'; 1 << 20];
        let mut new = old.clone();
        new[100] = b'y';
        let (outcome, _, fed) = brief(json!({}), [&old, &new], 4096);
        assert_eq!(outcome, "different");
        assert_eq!(fed, [4096, 4096]);
        let longer = [old.as_slice(), b"z"].concat();
        let (outcome, _, fed) = brief(json!({}), [&old, &longer], 4096);
        assert_eq!(outcome, "different");
        assert_eq!(fed, [old.len(), old.len() + 1]);
    }

    #[test]
    fn ignore_options_compare_line_keys_once_neither_is_binary() {
        let cases: [(Value, &[u8], &[u8], &str); 8] = [
            (json!({"ignore_case": true}), b"A\nb\n", b"a\nB\n", "equal"),
            (json!({"ignore_case": true}), b"a", b"a\n", "different"),
            (
                json!({"ignore_all_space": true}),
                b"a b\n",
                b"ab\n",
                "equal",
            ),
            (json!({"ignore_all_space": true}), b"a", b"a\n", "equal"),
            (
                json!({"ignore_all_space": true}),
                b"a\n",
                b"a\n\n",
                "different",
            ),
            (
                json!({"ignore_space_change": true}),
                b"a b\n",
                b"a  b\n",
                "equal",
            ),
            (
                json!({"ignore_space_change": true}),
                b"a\n",
                b"a\nb\n",
                "different",
            ),
            (
                json!({"ignore_case": true}),
                b"A\0\n",
                b"a\0\n",
                "different",
            ),
        ];
        for (options, old, new, outcome) in cases {
            for chunk in [1, 2, 4096] {
                let (got, _, _) = brief(options.clone(), [old, new], chunk);
                assert_eq!(got, outcome, "{options} {old:?} {new:?} by {chunk}");
            }
        }
        let text = brief(
            json!({"ignore_case": true, "text": true}),
            [b"A\0\n", b"a\0\n"],
            1,
        );
        assert_eq!(text.0, "equal");
    }

    #[test]
    fn line_keys_hold_a_line_of_each_at_a_time() {
        let old: Vec<u8> = (0..20_000)
            .flat_map(|n| format!("Line {n}\n").into_bytes())
            .collect();
        let mut new = old.to_ascii_lowercase();
        let at = new.len() / 2;
        new[at] = b'#';
        let (outcome, _, fed) = brief(json!({"ignore_case": true}), [&old, &new], 4096);
        assert_eq!(outcome, "different");
        assert!(fed[0] < at + 2 * 4096 && fed[1] < at + 2 * 4096, "{fed:?}");
    }

    #[test]
    fn a_comparison_past_the_most_it_holds_runs_out_of_memory() {
        let refusal = |options: &str, input: &[u8]| {
            let mut stream = crate::open("diff", options.as_bytes()).unwrap();
            let mut fed = 0;
            loop {
                match stream.feed_input(0, input, &mut Vec::new()) {
                    Ok(()) => fed += input.len(),
                    Err(err) => return (fed, err.message, err.status),
                }
            }
        };
        let said = || ("memory exhausted".to_owned(), 2);
        let (fed, message, status) = refusal("{}", &[b'a'; 1 << 20]);
        assert_eq!((fed, (message, status)), (super::MAX_HELD, said()));
        let (fed, message, status) = refusal("{}", &b"a\n".repeat(1 << 10));
        assert_eq!((message, status), said());
        assert!(fed < super::MAX_HELD / 10, "short lines cost their tables");
        let brief = r#"{"brief": true, "ignore_case": true}"#;
        let (fed, message, status) = refusal(brief, &[b'a'; 1 << 20]);
        assert_eq!((fed, (message, status)), (super::MAX_HELD, said()));
    }

    #[test]
    fn the_lines_an_option_rewrites_count_towards_the_most_held() {
        let half = super::MAX_HELD / 2;
        // Its tabs spaced out, a line takes four times its length.
        for (options, input, fits) in [
            (r#"{"ignore_case": true}"#, vec![b'A'; half - 4096], true),
            (r#"{"ignore_case": true}"#, vec![b'A'; half + 4096], false),
            (
                r#"{"ignore_tab_expansion": true}"#,
                b"a\t".repeat(half / 16),
                true,
            ),
            (
                r#"{"ignore_tab_expansion": true}"#,
                b"a\t".repeat(half / 4),
                false,
            ),
        ] {
            let mut stream = crate::open("diff", options.as_bytes()).unwrap();
            let mut out = Vec::new();
            stream.feed_input(0, &input, &mut out).unwrap();
            stream.end_input(0, &mut out).unwrap();
            stream.end_input(1, &mut out).unwrap();
            let mut refusal = None;
            while refusal.is_none() && stream.busy() {
                refusal = stream.drain(&mut out).err();
                out.clear();
            }
            let refused = refusal.map(|err| (err.message, err.status));
            let said = ("memory exhausted".to_owned(), 2);
            assert_eq!(
                refused,
                (!fits).then_some(said),
                "{options} {}",
                input.len()
            );
        }
    }

    /// How many turns the host has until the first output or the end, and the
    /// status after them.
    fn turns(options: Value, inputs: [&[u8]; 2]) -> (usize, i32) {
        let mut stream = crate::open("diff", options.to_string().as_bytes()).unwrap();
        let mut out = Vec::new();
        for (index, input) in inputs.into_iter().enumerate() {
            stream.feed_input(index, input, &mut out).unwrap();
            stream.end_input(index, &mut out).unwrap();
        }
        let mut turns = 0;
        while stream.busy() && out.is_empty() {
            stream.drain(&mut out).unwrap();
            turns += 1;
        }
        (turns, stream.status())
    }

    #[test]
    fn a_long_line_is_compared_over_many_turns() {
        let line = |start: &[u8], end: &[u8]| {
            [start, b"One Long ".repeat(1 << 15).as_slice(), end].concat()
        };
        let (old, new) = (line(b"", b"x\n"), line(b"", b"y\n"));
        let blank = [b" \t".repeat(1 << 17).as_slice(), b"\n"].concat();
        let slices = old.len() >> 14;
        let brief = json!({"brief": true, "ignore_case": true});
        for (options, inputs, status) in [
            (json!({"ignore_case": true}), [&old, &new], 1),
            (brief.clone(), [&old, &new], 1),
            (brief, [&old, &old], 0),
            (json!({"ignore_all_space": true}), [&blank, &old], 1),
            (
                json!({"ignore_all_space": true, "ignore_blank_lines": true}),
                [&blank, &Vec::new()],
                0,
            ),
        ] {
            let (turns, found) = turns(options.clone(), inputs.map(Vec::as_slice));
            assert!(turns >= slices, "{turns} turns of {slices}, {options}");
            assert_eq!(found, status, "{options}");
        }
        let blanks = json!({"brief": true, "ignore_all_space": true});
        let (turns, status) = turns(blanks, [&line(b"a", b"\n"), &line(b"b", b"\n")]);
        assert!(turns < 40, "{turns} turns to a difference at the start");
        assert_eq!(status, 1);
    }

    #[test]
    fn a_whole_diff_reads_one_input_then_the_other() {
        let mut stream = crate::open("diff", b"{}").unwrap();
        let mut out = Vec::new();
        assert_eq!(stream.wants(), Some(0));
        stream.feed_input(0, b"a\n", &mut out).unwrap();
        stream.end_input(0, &mut out).unwrap();
        assert_eq!(stream.wants(), Some(1));
        stream.end_input(1, &mut out).unwrap();
        assert_eq!(stream.wants(), None);
        assert!(stream.busy(), "the comparison waits for the host's turns");
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
        assert_eq!(stream.status(), 1);
        assert_eq!(out, b"1d0\n< a\n");
    }
}

#[cfg(test)]
mod hunk_tests {
    use similar::group_diff_ops;

    use super::*;

    #[test]
    fn hunks_come_out_as_the_crate_groups_them() {
        let mut seed = 5u32;
        let mut next = |bound: usize| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 8) as usize % bound
        };
        for case in 0..3000 {
            let (mut ops, mut old_index, mut new_index) = (Vec::new(), 0, 0);
            let first = next(2);
            for at in 0..next(12) {
                let len = 1 + next(9);
                if (at + first) % 2 == 0 {
                    ops.push(DiffOp::Equal {
                        old_index,
                        new_index,
                        len,
                    });
                } else {
                    ops.push(DiffOp::Replace {
                        old_index,
                        old_len: len,
                        new_index,
                        new_len: len,
                    });
                }
                (old_index, new_index) = (old_index + len, new_index + len);
            }
            let mut hunks = Hunks {
                context: case % 5,
                ..Hunks::default()
            };
            for op in &ops {
                hunks.add(*op, false);
            }
            let found: Vec<Vec<DiffOp>> = hunks
                .finish()
                .into_iter()
                .map(|hunk| hunk.into_iter().map(|(op, _)| op).collect())
                .collect();
            assert_eq!(found, group_diff_ops(ops.clone(), case % 5), "{ops:?}");
        }
    }

    #[test]
    fn a_hunk_of_changes_set_aside_is_none() {
        let change = |at: usize| DiffOp::Replace {
            old_index: at,
            old_len: 1,
            new_index: at,
            new_len: 1,
        };
        let equal = |at: usize, len: usize| DiffOp::Equal {
            old_index: at,
            new_index: at,
            len,
        };
        let mut hunks = Hunks {
            context: 1,
            ..Hunks::default()
        };
        for (op, ignorable) in [
            (change(0), true),
            (equal(1, 9), false),
            (change(10), true),
            (equal(11, 2), false),
            (change(13), false),
        ] {
            hunks.add(op, ignorable);
        }
        assert_eq!(
            hunks.finish(),
            [vec![
                (equal(9, 1), false),
                (change(10), true),
                (equal(11, 2), false),
                (change(13), false),
            ]]
        );
    }

    /// The gaps diffutils 3.10 keeps two changes in one hunk over, measured
    /// under `-B`: up to twice the context, and before a change set aside less
    /// than the context.
    #[test]
    fn a_change_set_aside_is_a_hunks_only_near_the_change_before_it() {
        for context in 0..4 {
            for (len, first, second) in (1..9).flat_map(|len| {
                [(false, false), (false, true), (true, false)].map(|(a, b)| (len, a, b))
            }) {
                let changed = |at: usize| DiffOp::Replace {
                    old_index: at,
                    old_len: 1,
                    new_index: at,
                    new_len: 1,
                };
                let equal = DiffOp::Equal {
                    old_index: 1,
                    new_index: 1,
                    len,
                };
                let mut hunks = Hunks {
                    context,
                    ..Hunks::default()
                };
                hunks.add(changed(0), first);
                hunks.add(equal, false);
                hunks.add(changed(len + 1), second);
                let joined = if second {
                    len < context
                } else {
                    len <= 2 * context
                };
                let found: Vec<usize> = hunks
                    .finish()
                    .iter()
                    .map(|hunk| {
                        hunk.iter()
                            .filter(|(op, _)| op.tag() != DiffTag::Equal)
                            .count()
                    })
                    .collect();
                let expected = match (joined, first || second) {
                    (true, _) => vec![2],
                    (false, true) => vec![1],
                    (false, false) => vec![1, 1],
                };
                assert_eq!(found, expected, "{context} {len} {first} {second}");
            }
        }
    }
}

#[cfg(test)]
mod anchored_tests {
    use similar::{Algorithm, capture_diff};

    use super::*;

    fn ends(lines: &[Vec<u8>]) -> Vec<usize> {
        let mut end = 0;
        let ends = lines.iter().map(|line| {
            end += line.len();
            end
        });
        [0].into_iter().chain(ends).collect()
    }

    fn anchored(old: &[Vec<u8>], new: &[Vec<u8>]) -> Vec<DiffOp> {
        let mut pace = Pace::default();
        let mut ops = std::pin::pin!(async {
            let numbers = numbered(
                Lines {
                    bytes: &old.concat(),
                    ends: &ends(old),
                },
                Lines {
                    bytes: &new.concat(),
                    ends: &ends(new),
                },
                &mut pace,
            )
            .await;
            let mut search = Search::new(numbers.held.len());
            anchored_ops(&numbers, &mut search, &mut pace).await
        });
        loop {
            let mut context = Context::from_waker(Waker::noop());
            if let Poll::Ready(ops) = ops.as_mut().poll(&mut context) {
                return ops;
            }
        }
    }

    fn lines(numbers: impl IntoIterator<Item = usize>) -> Vec<Vec<u8>> {
        numbers
            .into_iter()
            .map(|n| format!("{n}\n").into_bytes())
            .collect()
    }

    /// Walks the ops in order: each side covered once, what is called equal
    /// equal.
    fn assert_describes(ops: &[DiffOp], old: &[Vec<u8>], new: &[Vec<u8>]) {
        let (mut at_old, mut at_new) = (0, 0);
        for op in ops {
            let (o, n) = (op.old_range(), op.new_range());
            assert_eq!((o.start, n.start), (at_old, at_new), "{op:?}");
            if matches!(op, DiffOp::Equal { .. }) {
                assert_eq!(old[o.clone()], new[n.clone()]);
            }
            (at_old, at_new) = (o.end, n.end);
        }
        assert_eq!((at_old, at_new), (old.len(), new.len()));
    }

    #[test]
    fn sparse_changes_come_out_as_one_search_reports_them() {
        let old = lines(1..=2000);
        let mut new = old.clone();
        new[4] = b"x\n".to_vec();
        new.remove(900);
        new.insert(1500, b"y\n".to_vec());
        let whole = capture_diff(Algorithm::Myers, &old, 0..old.len(), &new, 0..new.len());
        assert_eq!(anchored(&old, &new), whole);
    }

    #[test]
    fn repeated_lines_shuffled_and_moved_still_describe_both_inputs() {
        let mut seed = 7u32;
        let mut next = |bound: u32| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            ((seed >> 8) % bound) as usize
        };
        for _ in 0..200 {
            let old = lines((0..next(60)).map(|_| next(25)));
            let new = lines((0..next(60)).map(|_| next(25)));
            assert_describes(&anchored(&old, &new), &old, &new);
        }
        let old = lines(0..100);
        let new = lines((50..100).chain(0..50));
        assert_describes(&anchored(&old, &new), &old, &new);
    }

    #[test]
    fn inputs_sharing_nothing_take_no_search() {
        let (old, new) = (lines(0..50), lines(100..120));
        assert_eq!(
            anchored(&old, &new),
            [DiffOp::Replace {
                old_index: 0,
                old_len: 50,
                new_index: 0,
                new_len: 20
            }]
        );
    }

    #[test]
    fn either_side_may_be_empty() {
        let some = lines(0..3);
        assert_describes(&anchored(&[], &some), &[], &some);
        assert_describes(&anchored(&some, &[]), &some, &[]);
        assert!(anchored(&[], &[]).is_empty());
    }
}
