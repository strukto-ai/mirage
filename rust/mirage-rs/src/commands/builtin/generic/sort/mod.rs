mod cost;
mod debug;
mod key;
mod modifiers;
pub(crate) mod number;
pub(crate) mod options;
mod random;
mod version;

use std::cmp::Ordering;
use std::slice;

use serde::Deserialize;

use crate::{
    Stream, StreamError,
    constants::{MAX_HELD, OUTPUT},
    parse_config,
};
use cost::{COST_BYTES, cost, lengths_cost, weight};
use key::{Compare, Comparison, Found, Held};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "snake_case", tag = "mode")]
enum Config {
    /// Sort records into runs: once the buffered records reach `run_bytes`
    /// (including the open record and `RECORD_OVERHEAD` per completed
    /// record) the stream is busy
    /// with that run, and every piece `drain` writes while it stays busy is
    /// one sorted run.
    Sort {
        compare: Compare,
        zero_terminated: bool,
        #[serde(deserialize_with = "crate::saturating_usize")]
        run_bytes: usize,
    },
    /// Merge `inputs` sorted runs, fed through `feed_input` as `wants`
    /// names them.
    Merge {
        compare: Compare,
        zero_terminated: bool,
        inputs: usize,
    },
    /// The first disorder refuses with its 1-based record number as the
    /// message, and the record as output unless checking quietly.
    Check {
        compare: Compare,
        zero_terminated: bool,
        #[serde(default)]
        quiet: bool,
    },
    /// Write each record with what every key reads marked beneath it
    /// (`--debug`); without `keyed` only the whole record is marked.
    Debug {
        compare: Compare,
        zero_terminated: bool,
        keyed: bool,
        utf8: bool,
    },
}

pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    Ok(match parse_config::<Config>(config)? {
        Config::Sort {
            compare,
            zero_terminated,
            run_bytes,
        } if compare.by_one_number() => {
            let found_bytes = 2 * (size_of::<Numbered>() - size_of::<Bare>()) + size_of::<Found>();
            Box::new(Sorter::<Numbered>::new(
                compare,
                separator(zero_terminated),
                run_bytes,
                found_bytes,
            ))
        }
        Config::Sort {
            compare,
            zero_terminated,
            run_bytes,
        } if compare.finds_keys() => {
            let found_bytes = 2 * (size_of::<Keyed>() - size_of::<Bare>())
                + compare.keys.len() * size_of::<Found>();
            Box::new(Sorter::<Keyed>::new(
                compare,
                separator(zero_terminated),
                run_bytes,
                found_bytes,
            ))
        }
        Config::Sort {
            compare,
            zero_terminated,
            run_bytes,
        } => Box::new(Sorter::<Bare>::new(
            compare,
            separator(zero_terminated),
            run_bytes,
            0,
        )),
        Config::Merge {
            compare,
            zero_terminated,
            inputs,
        } => Box::new(Merger::new(compare, separator(zero_terminated), inputs)),
        Config::Check {
            compare,
            zero_terminated,
            quiet,
        } => Box::new(Checker {
            compare,
            quiet,
            separator: separator(zero_terminated),
            records: crate::commands::builtin::utils::records::Records::default(),
            previous: Vec::new(),
            index: 0,
            comparison: Comparison::default(),
            paused: false,
            copying: false,
        }),
        Config::Debug {
            compare,
            zero_terminated,
            keyed,
            utf8,
        } => Box::new(debug::Marker {
            compare,
            separator: separator(zero_terminated),
            keyed,
            utf8,
            records: crate::commands::builtin::utils::records::Records::default(),
            writing: None,
        }),
    })
}

fn separator(zero_terminated: bool) -> u8 {
    if zero_terminated { 0 } else { b'\n' }
}

const RECORD_OVERHEAD: usize = 64;

/// A record of a run, its bytes at `lo..hi` of the buffered data.
trait Span: Copy + Send + Sync + 'static {
    fn new(lo: usize, hi: usize) -> Self;

    fn lo(&self) -> usize;

    fn hi(&self) -> usize;

    fn bytes<'a>(&self, data: &'a [u8]) -> &'a [u8] {
        &data[self.lo()..self.hi()]
    }

    /// Find what the run orders the record by, once, for a record of at
    /// most `COST_BYTES`, adding any keys it finds to `found`.
    fn prepare(&mut self, _compare: &Compare, _record: &[u8], _found: &mut Vec<Found>) {}

    /// The order of two records from what `prepare` found, or None when
    /// either has nothing.
    fn by_found(
        _compare: &Compare,
        _data: &[u8],
        _found: &[Found],
        _a: Self,
        _b: Self,
    ) -> Option<Ordering> {
        None
    }
}

const NOT_FOUND: usize = usize::MAX;

/// A record of a sort with no keys to find, no larger than it was.
#[derive(Clone, Copy, Default)]
struct Bare {
    lo: usize,
    hi: usize,
}

impl Span for Bare {
    fn new(lo: usize, hi: usize) -> Self {
        Bare { lo, hi }
    }

    fn lo(&self) -> usize {
        self.lo
    }

    fn hi(&self) -> usize {
        self.hi
    }
}

/// A record of a keyed sort and where its found keys start, `NOT_FOUND`
/// when they were not found.
#[derive(Clone, Copy, Default)]
struct Keyed {
    lo: usize,
    hi: usize,
    found: usize,
}

impl Span for Keyed {
    fn new(lo: usize, hi: usize) -> Self {
        Keyed {
            lo,
            hi,
            found: NOT_FOUND,
        }
    }

    fn lo(&self) -> usize {
        self.lo
    }

    fn hi(&self) -> usize {
        self.hi
    }

    fn prepare(&mut self, compare: &Compare, record: &[u8], found: &mut Vec<Found>) {
        self.found = found.len();
        compare.find(record, found);
    }

    #[inline(always)]
    fn by_found(
        compare: &Compare,
        data: &[u8],
        found: &[Found],
        a: Self,
        b: Self,
    ) -> Option<Ordering> {
        if a.found == NOT_FOUND || b.found == NOT_FOUND {
            return None;
        }
        let keys = compare.keys.len();
        Some(compare.found(
            a.bytes(data),
            &found[a.found..a.found + keys],
            b.bytes(data),
            &found[b.found..b.found + keys],
        ))
    }
}

/// A record of a sort by one number and that number as a word that orders
/// as the number does (`number_word`), so two records compare without
/// reading either until their numbers tie. A number whose digits do not
/// fit a word is found instead, and `word` holds `UNFIT` and where its key
/// is in the run's found keys. 0 is a record never prepared.
#[derive(Clone, Copy, Default)]
struct Numbered {
    lo: usize,
    hi: usize,
    word: u64,
}

/// The top bits of a `Numbered` word holding a found key's place.
const UNFIT: u64 = 3 << 62;

impl Numbered {
    fn fits(self) -> bool {
        self.word & UNFIT != UNFIT
    }

    /// Where its found key is, for a number that does not fit a word.
    fn key(self) -> usize {
        (self.word & !UNFIT) as usize
    }

    fn held(self, found: &[Found]) -> Held<'_> {
        if self.fits() {
            Held::Word(self.word)
        } else {
            Held::Found(&found[self.key()])
        }
    }

    /// `by_found` for a number that fits a word against one that does not,
    /// rare enough to keep out of the comparison every other pair takes.
    #[cold]
    #[inline(never)]
    fn by_mixed(compare: &Compare, data: &[u8], found: &[Found], a: Self, b: Self) -> Ordering {
        compare.by_held(a.bytes(data), a.held(found), b.bytes(data), b.held(found))
    }
}

impl Span for Numbered {
    fn new(lo: usize, hi: usize) -> Self {
        Numbered { lo, hi, word: 0 }
    }

    fn lo(&self) -> usize {
        self.lo
    }

    fn hi(&self) -> usize {
        self.hi
    }

    fn prepare(&mut self, compare: &Compare, record: &[u8], found: &mut Vec<Found>) {
        self.word = compare.number_word(record).unwrap_or_else(|key| {
            found.push(key);
            UNFIT | (found.len() - 1) as u64
        });
    }

    #[inline(always)]
    fn by_found(
        compare: &Compare,
        data: &[u8],
        found: &[Found],
        a: Self,
        b: Self,
    ) -> Option<Ordering> {
        if a.word == 0 || b.word == 0 {
            return None;
        }
        Some(match (a.fits(), b.fits()) {
            (true, true) => {
                let order = compare.number_order(a.word.cmp(&b.word));
                if order != Ordering::Equal {
                    return Some(order);
                }
                compare.last_resort(a.bytes(data), b.bytes(data))
            }
            (false, false) => compare.found(
                a.bytes(data),
                slice::from_ref(&found[a.key()]),
                b.bytes(data),
                slice::from_ref(&found[b.key()]),
            ),
            _ => Self::by_mixed(compare, data, found, a, b),
        })
    }
}

fn append(buffer: &mut Vec<u8>, input: &[u8]) -> Result<(), StreamError> {
    let needed = buffer.len().saturating_add(input.len());
    if needed > buffer.capacity() {
        let grown = buffer
            .capacity()
            .saturating_mul(2)
            .min(MAX_HELD + MAX_HELD / 2);
        buffer
            .try_reserve_exact(needed.max(grown) - buffer.len())
            .map_err(|_| StreamError::refusal(b"sort: memory exhausted", 2))?;
    }
    buffer.extend_from_slice(input);
    Ok(())
}

fn write_record(
    data: &[u8],
    pos: &mut usize,
    end: usize,
    separator: u8,
    out: &mut Vec<u8>,
) -> bool {
    let full = out.len() + OUTPUT - out.len() % OUTPUT;
    let stop = end.min(*pos + full - out.len());
    out.extend_from_slice(&data[*pos..stop]);
    *pos = stop;
    if stop == end && out.len() < full {
        out.push(separator);
        true
    } else {
        false
    }
}

/// Work charged per call. Exact numeric and whole-record lexical
/// comparisons resume after this byte allowance.
const STEP: usize = 4 * 1024;

/// The most records one block sort orders, and the most weight: a block
/// of long records ends sooner.
const BLOCK: usize = 512;

/// Only a left run is copied. The final merge subsumes all earlier left
/// runs on that side, so only the right subtree can require more space.
fn merge_capacity(mut bounds: &[usize]) -> usize {
    let mut capacity = 0;
    while bounds.len() > 2 {
        let mid = (bounds.len() - 1).next_power_of_two() / 2;
        capacity = capacity.max(bounds[mid] - bounds[0]);
        bounds = &bounds[mid..];
    }
    capacity
}

/// Where a run is: its records are sorted a block at a time, the blocks
/// merged a step at a time, and the run then written a piece at a time.
enum Phase<S> {
    Idle,
    Blocks {
        next: usize,
    },
    /// Merge from `scratch[left..]` and `spans[right..]` into `spans[out..]`.
    /// Only the left run needs a copy. Output cannot overtake the right.
    Merge {
        pair: usize,
        left: usize,
        right: usize,
        out: usize,
    },
    /// Writing the sorted run: the next record and, for `-u`, the last one
    /// kept.
    Write {
        next: usize,
        kept: Option<S>,
        offset: Option<usize>,
    },
}

/// Records buffer until they fill a run; the stream is then busy and every
/// `drain` does a bounded step of sorting or writes a piece, until the run
/// is out. `feed` with no bytes starts the next run from what is already
/// buffered, and after `finish` from whatever is left. Each block sort
/// first finds the keys of its records of at most `COST_BYTES` when its
/// spans are `Keyed`, so they are compared from then on without reading
/// their fields again; a record counts `found_bytes` more for them.
struct Sorter<S> {
    compare: Compare,
    separator: u8,
    run_bytes: usize,
    found_bytes: usize,
    data: Vec<u8>,
    spans: Vec<S>,
    /// The left run of the current pair.
    scratch: Vec<S>,
    /// The most records a run's merge passes have held: each run's
    /// `scratch` is allocated that large, so it takes the block the last
    /// run's freed rather than one a little larger, which fragmented the
    /// wasm heap until the heap grew.
    scratch_len: usize,
    found: Vec<Found>,
    /// Where each sorted run of `spans` starts, then where the last ends.
    bounds: Vec<usize>,
    /// `data[..scanned]` is split into records; the next starts at `start`.
    scanned: usize,
    start: usize,
    size: usize,
    phase: Phase<S>,
    ended: bool,
    comparison: Comparison,
}

impl<S: Span> Sorter<S> {
    fn new(mut compare: Compare, separator: u8, run_bytes: usize, found_bytes: usize) -> Self {
        // A plain whole-line key duplicates the bytewise tie breaker.
        if !compare.unique
            && !compare.stable
            && let Some(reverse) = compare.whole_order()
        {
            compare.keys.clear();
            compare.reverse = reverse;
        }
        Sorter {
            compare,
            separator,
            run_bytes,
            found_bytes,
            data: Vec::new(),
            spans: Vec::new(),
            scratch: Vec::new(),
            scratch_len: 0,
            found: Vec::new(),
            bounds: Vec::new(),
            scanned: 0,
            start: 0,
            size: 0,
            phase: Phase::Idle,
            ended: false,
            comparison: Comparison::default(),
        }
    }

    /// Split buffered bytes into records, stopping once they fill a run;
    /// true when they did.
    fn scan(&mut self) -> bool {
        while let Some(at) = memchr::memchr(self.separator, &self.data[self.scanned..]) {
            let end = self.scanned + at;
            self.spans.push(S::new(self.start, end));
            self.size += end - self.start + RECORD_OVERHEAD + self.found_bytes;
            self.start = end + 1;
            self.scanned = self.start;
            if self.size >= self.run_bytes {
                return true;
            }
        }
        self.scanned = self.data.len();
        !self.spans.is_empty()
            && self.size.saturating_add(self.data.len() - self.start) >= self.run_bytes
    }

    /// Start a run from the buffered records: a full one, or once input
    /// has ended whatever is left.
    fn advance(&mut self) {
        if self.scan() {
            self.start_run();
            return;
        }
        if !self.ended {
            return;
        }
        if self.start < self.data.len() {
            self.spans.push(S::new(self.start, self.data.len()));
            self.start = self.data.len();
            self.scanned = self.start;
        }
        if self.spans.is_empty() {
            self.release();
        } else {
            self.start_run();
        }
    }

    fn start_run(&mut self) {
        self.bounds.clear();
        self.bounds.push(0);
        self.phase = Phase::Blocks { next: 0 };
    }

    fn release(&mut self) {
        self.data = Vec::new();
        self.spans = Vec::new();
        self.scratch = Vec::new();
        self.found = Vec::new();
        self.bounds = Vec::new();
        self.scanned = 0;
        self.start = 0;
    }

    /// Two records' order, from their found keys when both have them,
    /// else a bounded step of the comparison; None while it goes on.
    fn order(&mut self, a: S, b: S, work: &mut usize, budget: usize) -> Option<Ordering> {
        if let Some(order) = S::by_found(&self.compare, &self.data, &self.found, a, b) {
            *work += lengths_cost(a.hi() - a.lo(), b.hi() - b.lo());
            return Some(order);
        }
        self.comparison.step(
            &self.compare,
            a.bytes(&self.data),
            b.bytes(&self.data),
            work,
            budget,
        )
    }

    /// One bounded step of sorting, or one piece of output.
    fn step(&mut self, out: &mut Vec<u8>) {
        let mut work = 0;
        while work < STEP {
            match self.phase {
                Phase::Idle => return,
                Phase::Blocks { next } => work += self.sort_block(next),
                Phase::Merge { .. } => work += self.merge_step(STEP - work),
                Phase::Write { .. } => {
                    self.write(out);
                    return;
                }
            }
        }
    }

    /// Sort the block of spans from `next`, as many as BLOCK allows, or
    /// once every block is sorted start merging them; returns the work.
    fn sort_block(&mut self, next: usize) -> usize {
        let count = self.spans.len();
        if next >= count {
            self.phase = if self.bounds.len() > 2 {
                self.scratch_len = self.scratch_len.max(merge_capacity(&self.bounds));
                self.scratch.reserve_exact(self.scratch_len);
                self.first_pair()
            } else {
                Phase::Write {
                    next: 0,
                    kept: None,
                    offset: None,
                }
            };
            return 0;
        }
        let mut end = next;
        let mut load = 0;
        while end < count && end - next < BLOCK && load < BLOCK {
            let weight = weight(self.spans[end].bytes(&self.data));
            if end > next && load + weight > BLOCK {
                break;
            }
            load += weight;
            end += 1;
        }
        for span in &mut self.spans[next..end] {
            if span.hi() - span.lo() <= COST_BYTES {
                let record = &self.data[span.lo()..span.hi()];
                span.prepare(&self.compare, record, &mut self.found);
            }
        }
        let (data, compare, found) = (&self.data, &self.compare, &self.found);
        let order = |&a: &S, &b: &S| {
            S::by_found(compare, data, found, a, b)
                .unwrap_or_else(|| compare.records(a.bytes(data), b.bytes(data)))
        };
        self.spans[next..end].sort_by(order);
        if next > 0
            && self.spans[next - 1].bytes(data).len() <= COST_BYTES
            && self.spans[next].bytes(data).len() <= COST_BYTES
            && order(&self.spans[next - 1], &self.spans[next]) != Ordering::Greater
        {
            self.bounds.pop();
        }
        self.bounds.push(end);
        self.phase = Phase::Blocks { next: end };
        // A record has its keys found, then meets about log2(BLOCK) others.
        load * 10
    }

    fn first_pair(&self) -> Phase<S> {
        Phase::Merge {
            pair: 0,
            left: 0,
            right: self.bounds[1],
            out: 0,
        }
    }

    /// Merge the current pass for up to `budget` work, a tie taking the
    /// left run so the sort stays stable; returns the work done.
    fn merge_step(&mut self, budget: usize) -> usize {
        let Phase::Merge {
            mut pair,
            mut left,
            mut right,
            mut out,
        } = self.phase
        else {
            return budget;
        };
        let runs = self.bounds.len() - 1;
        let mut work = 0;
        while work < budget {
            if pair >= runs {
                self.bounds.truncate(runs.div_ceil(2) + 1);
                self.phase = if self.bounds.len() > 2 {
                    self.first_pair()
                } else {
                    self.scratch = Vec::new();
                    Phase::Write {
                        next: 0,
                        kept: None,
                        offset: None,
                    }
                };
                return work;
            }
            let mid = self.bounds[pair + 1];
            let hi = self.bounds[(pair + 2).min(runs)];
            let lo = self.bounds[pair];
            if left == mid - lo || mid == hi {
                // The remaining right records are already in place.
                self.bounds[pair / 2 + 1] = hi;
                self.scratch.clear();
                pair += 2;
                left = 0;
                right = self.bounds[(pair + 1).min(runs)];
                out = hi;
                continue;
            }
            let start = lo + self.scratch.len();
            if start < mid {
                let n = (mid - start).min(budget - work);
                self.scratch
                    .extend_from_slice(&self.spans[start..start + n]);
                work += n;
                continue;
            }
            let take_left = if right >= hi {
                true
            } else {
                let Some(order) =
                    self.order(self.spans[right], self.scratch[left], &mut work, budget)
                else {
                    break;
                };
                order != Ordering::Less
            };
            self.spans[out] = if take_left {
                left += 1;
                self.scratch[left - 1]
            } else {
                right += 1;
                self.spans[right - 1]
            };
            out += 1;
            work += 1;
        }
        self.phase = Phase::Merge {
            pair,
            left,
            right,
            out,
        };
        work
    }

    fn write(&mut self, out: &mut Vec<u8>) {
        let Phase::Write {
            mut next,
            mut kept,
            mut offset,
        } = self.phase
        else {
            return;
        };
        let mut work = 0;
        let full = out.len() + OUTPUT - out.len() % OUTPUT;
        while next < self.spans.len() && out.len() < full && work < STEP {
            let span = self.spans[next];
            if offset.is_none() && self.compare.unique {
                if let Some(last) = kept {
                    let Some(order) = self.order(last, span, &mut work, STEP) else {
                        break;
                    };
                    if order == Ordering::Equal {
                        next += 1;
                        continue;
                    }
                }
            }
            if write_record(
                &self.data,
                offset.get_or_insert(span.lo()),
                span.hi(),
                self.separator,
                out,
            ) {
                kept = Some(span);
                offset = None;
                next += 1;
            }
        }
        if next < self.spans.len() {
            self.phase = Phase::Write { next, kept, offset };
            return;
        }
        self.phase = Phase::Idle;
        self.spans.clear();
        self.found.clear();
        self.size = 0;
        if self.ended {
            // Once input has ended no feed comes to start the next run, so
            // start it here; `advance` releases when nothing is left.
            self.advance();
            return;
        }
        self.data.drain(..self.start);
        crate::release_capacity(&mut self.data);
        self.scanned -= self.start;
        self.start = 0;
    }

    fn idle(&self) -> Result<(), StreamError> {
        match self.phase {
            Phase::Idle => Ok(()),
            _ => Err(StreamError::new("sort: a run is still being sorted")),
        }
    }
}

impl<S: Span> Stream for Sorter<S> {
    fn feed(&mut self, input: &[u8], _out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.idle()?;
        append(&mut self.data, input)?;
        self.advance();
        Ok(())
    }

    fn finish(&mut self, _out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.idle()?;
        self.ended = true;
        self.advance();
        Ok(())
    }

    fn busy(&self) -> bool {
        !matches!(self.phase, Phase::Idle)
    }

    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.step(out);
        Ok(())
    }
}

/// One merge input: its bytes, where its next record starts and, once
/// found, where it ends, so a long record is searched once, and the keys
/// of that record, so a merge reads its fields once however many records
/// it meets.
#[derive(Default)]
struct Input {
    buf: Vec<u8>,
    pos: usize,
    ended: bool,
    end: Option<usize>,
    searched: usize,
    head_keys: HeadKeys,
}

/// Where the keys of a record of at most `COST_BYTES` are, found once,
/// for a merge whose comparison `finds_keys`; for a merge by one number,
/// its number word when the digits fit one (`word`, else 0).
#[derive(Default)]
struct HeadKeys {
    keys: Vec<Found>,
    word: u64,
    found: bool,
}

impl HeadKeys {
    fn find(&mut self, compare: &Compare, record: &[u8]) {
        if self.found || record.len() > COST_BYTES {
            return;
        }
        self.found = true;
        self.word = 0;
        self.keys.clear();
        if !compare.by_one_number() {
            compare.find(record, &mut self.keys);
            return;
        }
        match compare.number_word(record) {
            Ok(word) => self.word = word,
            Err(key) => self.keys.push(key),
        }
    }

    fn forget(&mut self) {
        self.found = false;
    }

    fn copy_from(&mut self, other: &HeadKeys) {
        self.keys.clone_from(&other.keys);
        self.word = other.word;
        self.found = other.found;
    }

    fn held(&self) -> Held<'_> {
        if self.word != 0 {
            Held::Word(self.word)
        } else {
            Held::Found(&self.keys[0])
        }
    }
}

/// The order of two records from the keys found for them, or None when
/// either has none.
#[inline(never)]
fn by_head_keys(
    compare: &Compare,
    a: &[u8],
    keys_a: &HeadKeys,
    b: &[u8],
    keys_b: &HeadKeys,
) -> Option<Ordering> {
    if !(keys_a.found && keys_b.found) {
        return None;
    }
    if keys_a.word == 0 && keys_b.word == 0 {
        return Some(compare.found(a, &keys_a.keys, b, &keys_b.keys));
    }
    Some(compare.by_held(a, keys_a.held(), b, keys_b.held()))
}

impl Input {
    fn locate(&mut self, separator: u8) {
        if self.end.is_some() {
            return;
        }
        let from = self.searched.max(self.pos);
        match memchr::memchr(separator, &self.buf[from..]) {
            Some(at) => self.end = Some(from + at),
            None => self.searched = self.buf.len(),
        }
    }

    /// Whether it has no next record yet and more may come.
    fn waits(&self) -> bool {
        !self.ended && self.head().is_none()
    }

    fn head(&self) -> Option<(usize, usize)> {
        match self.end {
            Some(end) => Some((self.pos, end)),
            None if self.ended && self.pos < self.buf.len() => Some((self.pos, self.buf.len())),
            None => None,
        }
    }

    fn consume(&mut self, hi: usize, separator: u8) {
        self.pos = (hi + 1).min(self.buf.len());
        self.end = None;
        self.head_keys.forget();
        self.searched = self.pos;
        if self.pos * 2 > self.buf.len() {
            self.buf.drain(..self.pos);
            crate::release_capacity(&mut self.buf);
            self.searched -= self.pos;
            self.pos = 0;
        }
        self.locate(separator);
    }
}

/// `sort -m`: the next record is always the smallest head, a tie going to
/// the earlier input; `-u` drops a record equal to the last one written.
/// A call merges up to STEP work, then the stream is busy until `drain`s
/// finish what the inputs hold.
struct Merger {
    compare: Compare,
    /// Whether the comparison gains by finding each short record's keys
    /// once.
    finds_keys: bool,
    separator: u8,
    inputs: Vec<Input>,
    previous: Option<Vec<u8>>,
    /// The keys of `previous`, the last record written, for `-u`.
    previous_keys: HeadKeys,
    paused: bool,
    tree: Tree,
    writing: Option<(usize, usize, usize)>,
    comparison: Comparison,
}

/// A node no input has reached yet.
const EMPTY: usize = usize::MAX;

/// A loser tree over the merge's inputs, so the next record costs about
/// log2(inputs) comparisons rather than one per input. Input `i` is leaf
/// `inputs + i`, and node `n`'s parent is `n / 2`: `nodes[0]` holds the
/// input whose head goes first and every other node the input that lost
/// the match there. Once the first input moves on to its next head, that
/// head replays only the matches from its leaf to the root.
struct Tree {
    nodes: Vec<usize>,
    /// How many inputs have entered the tree; until all have, the first
    /// to reach a node waits there for the winner of its other side.
    entered: usize,
    /// An input on its way up and the node it meets next.
    climbing: Option<(usize, usize)>,
}

impl Tree {
    fn new(inputs: usize) -> Self {
        Tree {
            nodes: vec![EMPTY; inputs],
            entered: 0,
            climbing: None,
        }
    }

    /// Send input `index` up from its leaf, once it has its next head.
    fn replay(&mut self, index: usize) {
        self.climbing = Some((index, (self.nodes.len() + index) / 2));
    }
}

impl Merger {
    fn new(compare: Compare, separator: u8, inputs: usize) -> Self {
        Merger {
            finds_keys: compare.finds_keys(),
            compare,
            separator,
            inputs: (0..inputs).map(|_| Input::default()).collect(),
            previous: None,
            previous_keys: HeadKeys::default(),
            paused: false,
            tree: Tree::new(inputs),
            writing: None,
            comparison: Comparison::default(),
        }
    }

    /// Whether input `a`'s head goes before input `b`'s, a tie going to the
    /// earlier input and an input with no head left after every other;
    /// None while a long comparison goes on.
    fn first(&mut self, a: usize, b: usize, work: &mut usize) -> Option<bool> {
        let ((a0, a1), (b0, b1)) = match (self.inputs[a].head(), self.inputs[b].head()) {
            (Some(x), Some(y)) => (x, y),
            (Some(_), None) => return Some(true),
            (None, Some(_)) => return Some(false),
            (None, None) => return Some(a < b),
        };
        if self.finds_keys {
            let left = &mut self.inputs[a];
            left.head_keys.find(&self.compare, &left.buf[a0..a1]);
            let right = &mut self.inputs[b];
            right.head_keys.find(&self.compare, &right.buf[b0..b1]);
        }
        let (left, right) = (&self.inputs[a], &self.inputs[b]);
        let (x, y) = (&left.buf[a0..a1], &right.buf[b0..b1]);
        let keyed = if self.finds_keys {
            by_head_keys(&self.compare, x, &left.head_keys, y, &right.head_keys)
        } else {
            None
        };
        let order = match keyed {
            Some(order) => {
                *work += cost(x, y);
                order
            }
            None => self.comparison.step(&self.compare, x, y, work, STEP)?,
        };
        Some(order.then(a.cmp(&b)) == Ordering::Less)
    }

    /// Carry the climbing input, then each input not yet entered, up the
    /// tree until it waits at a node or reaches the root; false when the
    /// work or a long comparison pauses it.
    fn climb(&mut self, work: &mut usize) -> bool {
        let count = self.inputs.len();
        loop {
            let (mut candidate, mut node) = match self.tree.climbing {
                Some(climbing) => climbing,
                None if self.tree.entered < count => {
                    let index = self.tree.entered;
                    self.tree.entered += 1;
                    (index, (count + index) / 2)
                }
                None => return true,
            };
            loop {
                if node == 0 {
                    self.tree.nodes[0] = candidate;
                    self.tree.climbing = None;
                    break;
                }
                let held = self.tree.nodes[node];
                if held == EMPTY {
                    self.tree.nodes[node] = candidate;
                    self.tree.climbing = None;
                    break;
                }
                if *work >= STEP {
                    self.tree.climbing = Some((candidate, node));
                    return false;
                }
                let Some(first) = self.first(candidate, held, work) else {
                    self.tree.climbing = Some((candidate, node));
                    return false;
                };
                if !first {
                    self.tree.nodes[node] = candidate;
                    candidate = held;
                }
                node /= 2;
            }
        }
    }

    fn pump(&mut self, out: &mut Vec<u8>) {
        self.paused = false;
        let mut work = 0;
        let full = out.len() + OUTPUT - out.len() % OUTPUT;
        loop {
            if let Some((index, mut pos, hi)) = self.writing {
                let start = pos;
                let done = write_record(&self.inputs[index].buf, &mut pos, hi, self.separator, out);
                if self.compare.unique {
                    self.previous
                        .get_or_insert_with(Vec::new)
                        .extend_from_slice(&self.inputs[index].buf[start..pos]);
                }
                self.writing = Some((index, pos, hi));
                if done {
                    if let Some(previous) = &mut self.previous {
                        crate::release_capacity(previous);
                    }
                    self.inputs[index].consume(hi, self.separator);
                    self.tree.replay(index);
                    self.writing = None;
                    work += 1;
                }
            }
            if out.len() == full || work >= STEP {
                self.paused = true;
                return;
            }
            if self.writing.is_some() {
                continue;
            }
            if self.waiting() {
                return;
            }
            if !self.climb(&mut work) || work >= STEP {
                self.paused = true;
                return;
            }
            let Some(&index) = self.tree.nodes.first() else {
                return;
            };
            let Some((lo, hi)) = self.inputs[index].head() else {
                return;
            };
            if self.compare.unique {
                if self.finds_keys {
                    let input = &mut self.inputs[index];
                    input.head_keys.find(&self.compare, &input.buf[lo..hi]);
                }
                if let Some(previous) = &self.previous {
                    let head = &self.inputs[index];
                    let record = &head.buf[lo..hi];
                    let keyed = if self.finds_keys {
                        by_head_keys(
                            &self.compare,
                            previous,
                            &self.previous_keys,
                            record,
                            &head.head_keys,
                        )
                    } else {
                        None
                    };
                    let order = match keyed {
                        Some(order) => {
                            work += cost(previous, record);
                            order
                        }
                        None => {
                            let Some(order) = self.comparison.step(
                                &self.compare,
                                previous,
                                record,
                                &mut work,
                                STEP,
                            ) else {
                                self.paused = true;
                                return;
                            };
                            order
                        }
                    };
                    if order == Ordering::Equal {
                        self.inputs[index].consume(hi, self.separator);
                        self.tree.replay(index);
                        continue;
                    }
                }
                let previous = self.previous.get_or_insert_with(Vec::new);
                previous.clear();
                if previous.capacity() < hi - lo {
                    *previous = Vec::new();
                    previous.reserve_exact(hi - lo);
                }
                if self.finds_keys {
                    self.previous_keys.copy_from(&self.inputs[index].head_keys);
                }
            }
            self.writing = Some((index, lo, hi));
        }
    }

    fn wanted(&self) -> Option<usize> {
        (0..self.inputs.len()).find(|&index| self.inputs[index].waits())
    }

    /// Whether an input must be fed before the merge goes on: once every
    /// input has entered the tree, only the one climbing can be.
    fn waiting(&self) -> bool {
        if self.tree.entered < self.inputs.len() {
            return self.wanted().is_some();
        }
        self.tree
            .climbing
            .is_some_and(|(index, _)| self.inputs[index].waits())
    }

    fn idle(&self) -> Result<(), StreamError> {
        if self.paused {
            return Err(StreamError::new("sort: a merge is still running"));
        }
        Ok(())
    }
}

impl Stream for Merger {
    fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.feed_input(0, input, out)
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.idle()?;
        for input in &mut self.inputs {
            input.ended = true;
        }
        self.pump(out);
        Ok(())
    }

    fn wants(&self) -> Option<usize> {
        if self.paused { None } else { self.wanted() }
    }

    fn busy(&self) -> bool {
        self.paused
    }

    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.paused {
            self.pump(out);
        }
        Ok(())
    }

    fn feed_input(
        &mut self,
        index: usize,
        input: &[u8],
        out: &mut Vec<u8>,
    ) -> Result<(), StreamError> {
        self.idle()?;
        let slot = self
            .inputs
            .get_mut(index)
            .ok_or_else(|| StreamError::new("no such merge input"))?;
        append(&mut slot.buf, input)?;
        slot.locate(self.separator);
        self.pump(out);
        Ok(())
    }

    fn end_input(&mut self, index: usize, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.idle()?;
        let slot = self
            .inputs
            .get_mut(index)
            .ok_or_else(|| StreamError::new("no such merge input"))?;
        slot.ended = true;
        self.pump(out);
        Ok(())
    }
}

struct Checker {
    compare: Compare,
    quiet: bool,
    separator: u8,
    records: crate::commands::builtin::utils::records::Records,
    previous: Vec<u8>,
    index: u64,
    comparison: Comparison,
    paused: bool,
    copying: bool,
}

impl Checker {
    fn pump(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.paused = false;
        let mut work = 0;
        while work < STEP {
            let crate::commands::builtin::utils::records::Take::Record((record, _)) =
                self.records.peek_span(self.separator)
            else {
                return Ok(());
            };
            if !self.copying {
                if self.index > 0 {
                    let Some(order) = self.comparison.step(
                        &self.compare,
                        &self.previous,
                        record,
                        &mut work,
                        STEP,
                    ) else {
                        break;
                    };
                    if order == Ordering::Greater
                        || (self.compare.unique && order == Ordering::Equal)
                    {
                        if !self.quiet {
                            out.extend_from_slice(record);
                        }
                        return Err(StreamError::new((self.index + 1).to_string()));
                    }
                }
                self.previous.clear();
                if self.previous.capacity() < record.len() {
                    self.previous = Vec::with_capacity(record.len());
                }
                self.copying = true;
            }
            if work >= STEP {
                break;
            }
            let copy = &mut self.previous;
            let end = record.len().min(copy.len() + (STEP - work) * COST_BYTES);
            work += 1 + (end - copy.len()) / COST_BYTES;
            copy.extend_from_slice(&record[copy.len()..end]);
            if end == record.len() {
                self.copying = false;
                self.index += 1;
                self.records.advance();
            }
        }
        self.paused = true;
        Ok(())
    }

    fn idle(&self) -> Result<(), StreamError> {
        if self.paused {
            Err(StreamError::new("sort: a check is still running"))
        } else {
            Ok(())
        }
    }
}

impl Stream for Checker {
    fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.idle()?;
        self.records
            .push(input)
            .map_err(|_| StreamError::refusal(b"sort: memory exhausted", 2))?;
        self.pump(out)
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.idle()?;
        self.records.end();
        self.pump(out)
    }

    fn busy(&self) -> bool {
        self.paused
    }

    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.paused { self.pump(out) } else { Ok(()) }
    }
}

#[cfg(test)]
mod tests;
