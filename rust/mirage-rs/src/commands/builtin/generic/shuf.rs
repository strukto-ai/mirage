use std::collections::{HashSet, VecDeque};

use serde::Deserialize;
use serde_json::json;

use crate::{Stream, StreamError, constants::WORK, parse_config};

const MEMORY: u64 = 1024 * 1024;
const DRAWS: usize = 16 * 1024;
/// The most records an indexed shuffle orders in memory; past it the
/// host's index spool swaps them.
const MAX_LINES: u64 = 1_000_000;
/// The most a range shuffle holds, its whole order or the values it has
/// drawn: past it shuf fails as the real one does once memory runs out.
const MAX_HELD: u64 = 1 << 30;
/// What one value costs a range shuffle in its order, and in the set of
/// values drawn.
const ORDER_COST: u64 = 8;
const SEEN_COST: u64 = 32;

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
enum Mode {
    Records,
    Count,
    Index,
    Shuffle,
    Scatter,
    Draw,
    Range,
    Indexed,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    mode: Mode,
    separator: u8,
    #[serde(default)]
    size: u64,
    #[serde(default)]
    available: u64,
    #[serde(default, deserialize_with = "decimal_u64")]
    need: u64,
    #[serde(default)]
    repeat: bool,
    #[serde(default, deserialize_with = "decimal_u64")]
    low: u64,
    #[serde(default, deserialize_with = "decimal_u64")]
    high: u64,
}

impl Config {
    /// Whether the shuffle holds its whole order: an index while it is
    /// short, a range while it is short or costs less than the values a
    /// sample would draw and fits what shuf holds.
    fn ordered(&self) -> bool {
        let available = self.available;
        !self.repeat
            && (available <= MAX_LINES
                || self.mode == Mode::Range
                    && available <= MAX_HELD / ORDER_COST
                    && available * ORDER_COST < self.need.saturating_mul(SEEN_COST))
    }
}

fn decimal_u64<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<u64, D::Error> {
    String::deserialize(deserializer)?
        .parse()
        .map_err(serde::de::Error::custom)
}

/// Uniform draws below a limit made from the host's 32-bit words as
/// `random_below` makes them on both hosts: one word, or two most
/// significant first past 32 bits, its top bits kept and a value past the
/// limit drawn again. Words are asked for only as many as the draws left
/// take with no redraw, so a seeded source, which answers exactly that
/// many, is left at the word `random_below` would leave next. A platform
/// source may answer more, which the next draws take.
#[derive(Default)]
struct Draws {
    words: VecDeque<u32>,
    limit: u64,
    left: usize,
    descending: bool,
}

fn words_for(limit: u64) -> usize {
    if limit >> 32 == 0 { 1 } else { 2 }
}

impl Draws {
    fn start(&mut self, limit: u64, count: usize, descending: bool) {
        self.limit = limit;
        self.left = count;
        self.descending = descending;
    }

    /// Make the draws the words on hand allow into `into`; the words the
    /// rest take at the least, 0 once every draw is made.
    fn make(&mut self, into: &mut VecDeque<u64>) -> usize {
        while self.left > 0 {
            let width = words_for(self.limit);
            if self.words.len() < width {
                return self.least() - self.words.len();
            }
            let mut drawn = 0u64;
            for _ in 0..width {
                drawn = (drawn << 32) | u64::from(self.words.pop_front().unwrap());
            }
            let value = drawn >> (width as u32 * 32 - (64 - self.limit.leading_zeros()));
            if value < self.limit {
                into.push_back(value);
                self.left -= 1;
                if self.descending {
                    self.limit -= 1;
                }
            }
        }
        0
    }

    /// The words the draws left take when none is drawn again.
    fn least(&self) -> usize {
        let wide = if words_for(self.limit) == 1 {
            0
        } else if !self.descending {
            self.left
        } else {
            let lowest = self.limit - (self.left as u64 - 1);
            (self.limit - lowest.max(1 << 32) + 1) as usize
        };
        self.left + wide
    }

    fn take(&mut self, data: &[u8], count: usize) -> Result<(), StreamError> {
        if data.len() < count * 4 || data.len() % 4 != 0 {
            return Err(StreamError::new("shuf: invalid random response"));
        }
        self.words.extend(
            data.chunks_exact(4)
                .map(|bytes| u32::from_le_bytes(bytes.try_into().unwrap())),
        );
        Ok(())
    }
}

#[derive(Clone, Copy)]
enum Phase {
    Load,
    Scan,
    Index,
    Initialize,
    Shuffle,
    Emit,
    Scatter,
    Flush(usize),
    Done,
}

enum Request {
    Read {
        offset: u64,
        size: usize,
    },
    /// Several windows of one spool, the index's or the records', joined
    /// in one reply.
    Gather {
        windows: Vec<(u64, u64)>,
        index: bool,
    },
    Words(usize),
    Write(usize),
    Swap {
        left: u64,
        right: u64,
    },
}

/// The host owns spools and randomness. Requests batch exact bounded draws,
/// preserving IdSource's next word as well as the resulting permutation.
struct Shuf {
    config: Config,
    phase: Phase,
    request: Option<Request>,
    taken: bool,
    data: Vec<u8>,
    at: usize,
    start: usize,
    index_start: u64,
    offset: u64,
    count: u64,
    last: Option<u8>,
    spans: Vec<(u32, u32)>,
    order: Vec<u64>,
    shuffle_left: u64,
    random: VecDeque<u64>,
    drawing: Draws,
    seen: HashSet<u64>,
    /// The index rows of the records picked next, in the order they print.
    rows: VecDeque<(u64, u64)>,
    emitted: u64,
    selected: Option<(u64, u64)>,
    bucket: Option<usize>,
    parts: [Vec<u8>; 16],
    counts: [u64; 16],
    sizes: [u64; 16],
}

pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let mut config: Config = parse_config(config)?;
    if config.mode == Mode::Range {
        config.available = config
            .high
            .checked_sub(config.low)
            .and_then(|n| n.checked_add(1))
            .ok_or_else(|| StreamError::new("shuf: invalid input range"))?;
    }
    let held = config.mode == Mode::Range
        && !config.repeat
        && !config.ordered()
        && config.need > MAX_HELD / SEEN_COST;
    if held || config.mode == Mode::Shuffle && config.size > MEMORY {
        return Err(StreamError::new("shuf: memory exhausted"));
    }
    if config.mode == Mode::Records {
        return Ok(Box::new(Plan::new(config)));
    }
    Ok(Box::new(create(config)))
}

fn create(config: Config) -> Shuf {
    let phase = match config.mode {
        Mode::Range | Mode::Indexed => Phase::Initialize,
        Mode::Count | Mode::Index => Phase::Done,
        _ => Phase::Load,
    };
    Shuf {
        config,
        phase,
        request: None,
        taken: false,
        data: Vec::new(),
        at: 0,
        start: 0,
        index_start: 0,
        offset: 0,
        count: 0,
        last: None,
        spans: Vec::new(),
        order: Vec::new(),
        shuffle_left: 0,
        random: VecDeque::new(),
        drawing: Draws::default(),
        seen: HashSet::new(),
        rows: VecDeque::new(),
        emitted: 0,
        selected: None,
        bucket: None,
        parts: std::array::from_fn(|_| Vec::new()),
        counts: [0; 16],
        sizes: [0; 16],
    }
}

impl Shuf {
    fn ask(&mut self, request: Request) {
        self.request = Some(request);
        self.taken = false;
    }
    fn draws(&mut self, limit: u64, count: usize, descending: bool) {
        self.drawing.start(limit, count.min(DRAWS), descending);
        self.make_draws();
    }
    fn make_draws(&mut self) {
        let words = self.drawing.make(&mut self.random);
        if words > 0 {
            self.ask(Request::Words(words));
        }
    }
    /// Ask for the index rows of the next picks, a gather's worth: drawn
    /// ones under `randomized`, else the next in order.
    fn gather_rows(&mut self, randomized: bool) -> Result<(), StreamError> {
        let left = self.config.need - self.emitted;
        let count = (WORK as u64 / 16).min(left) as usize;
        let mut windows = Vec::with_capacity(count);
        for at in self.emitted..self.emitted + count as u64 {
            let pick = if randomized {
                match self.random.pop_front() {
                    Some(pick) if pick < self.config.available => pick,
                    Some(_) => return Err(StreamError::new("shuf: random draw out of range")),
                    None => break,
                }
            } else if !self.order.is_empty() {
                self.order[at as usize]
            } else {
                at
            };
            windows.push((pick * 16, 16));
        }
        self.ask(Request::Gather {
            windows,
            index: true,
        });
        Ok(())
    }

    /// Ask for the records of the rows read, as many as `room` holds with
    /// their separators; a row past a record's limit stays for later.
    fn gather_records(&mut self, room: u64) {
        let mut windows = Vec::new();
        let mut size = 0;
        while let Some(&(start, end)) = self.rows.front() {
            let len = end - start;
            if len >= WORK as u64 || size + len + 1 > room {
                break;
            }
            size += len + 1;
            windows.push((start, len));
            self.rows.pop_front();
        }
        self.ask(Request::Gather {
            windows,
            index: false,
        });
    }

    fn indexed(&self) -> bool {
        self.config.mode == Mode::Indexed
            || self.config.mode == Mode::Draw && self.config.size > MEMORY
    }

    fn step(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let mut work = WORK;
        let output_end = out.len() + WORK;
        while work > 0 && out.len() < output_end && self.request.is_none() {
            work -= 1;
            match self.phase {
                Phase::Done => break,
                Phase::Index => {
                    if output_end - out.len() < 16 {
                        break;
                    }
                    let end = self.data.len().min(self.at + work);
                    if let Some(found) =
                        memchr::memchr(self.config.separator, &self.data[self.at..end])
                    {
                        let next = self.at + found + 1;
                        let offset = self.offset + next as u64;
                        out.extend_from_slice(&self.index_start.to_le_bytes());
                        out.extend_from_slice(&(offset - self.index_start - 1).to_le_bytes());
                        self.index_start = offset;
                        self.at = next;
                        self.count += 1;
                        work -= found + 1;
                    } else {
                        work -= end - self.at;
                        self.at = end;
                    }
                    if self.at == self.data.len() {
                        self.offset += self.data.len() as u64;
                        self.data.clear();
                        self.at = 0;
                        self.phase = Phase::Done;
                    }
                }
                Phase::Load => {
                    if self.config.mode == Mode::Draw && self.indexed() {
                        self.phase = Phase::Emit;
                    } else if self.offset < self.config.size {
                        self.ask(Request::Read {
                            offset: self.offset,
                            size: (self.config.size - self.offset).min(WORK as u64) as usize,
                        });
                    } else {
                        self.phase = if self.config.mode == Mode::Scatter {
                            Phase::Done
                        } else {
                            Phase::Scan
                        };
                    }
                }
                Phase::Scan => {
                    let end = self.data.len().min(self.at + work);
                    if let Some(found) =
                        memchr::memchr(self.config.separator, &self.data[self.at..end])
                    {
                        let cut = self.at + found;
                        self.spans.push((self.start as u32, cut as u32));
                        self.start = cut + 1;
                        self.at = self.start;
                        work -= found + 1;
                    } else {
                        work -= end - self.at;
                        self.at = end;
                    }
                    if self.at == self.data.len() {
                        if self.start < self.data.len() {
                            self.spans.push((self.start as u32, self.data.len() as u32));
                        }
                        if self.spans.len() as u64 != self.config.available {
                            return Err(StreamError::new("shuf: invalid record count"));
                        }
                        self.shuffle_left = self.spans.len() as u64;
                        self.phase = if self.config.repeat {
                            Phase::Emit
                        } else {
                            Phase::Shuffle
                        };
                    }
                }
                Phase::Initialize => {
                    if self.config.ordered() {
                        if (self.order.len() as u64) < self.config.available {
                            self.order.push(self.order.len() as u64);
                            continue;
                        }
                        self.shuffle_left = self.order.len() as u64;
                        self.phase = Phase::Shuffle;
                    } else if !self.config.repeat && self.indexed() {
                        self.shuffle_left = self.config.available;
                        self.phase = Phase::Shuffle;
                    } else {
                        self.phase = Phase::Emit;
                    }
                }
                Phase::Shuffle => {
                    if self.shuffle_left <= 1 {
                        self.phase = Phase::Emit;
                        continue;
                    }
                    let Some(pick) = self.random.pop_front() else {
                        self.draws(
                            self.shuffle_left,
                            (self.shuffle_left - 1).min(DRAWS as u64) as usize,
                            true,
                        );
                        continue;
                    };
                    if pick >= self.shuffle_left {
                        return Err(StreamError::new("shuf: random draw out of range"));
                    }
                    if self.config.mode == Mode::Shuffle {
                        self.spans
                            .swap(self.shuffle_left as usize - 1, pick as usize);
                    } else if self.indexed() && self.order.is_empty() {
                        self.ask(Request::Swap {
                            left: self.shuffle_left - 1,
                            right: pick,
                        });
                    } else {
                        self.order
                            .swap(self.shuffle_left as usize - 1, pick as usize);
                    }
                    self.shuffle_left -= 1;
                }
                Phase::Emit => {
                    if let Some((offset, end)) = self.selected {
                        if offset < end {
                            let len = (end - offset).min((output_end - out.len()) as u64) as usize;
                            if self.indexed() {
                                self.ask(Request::Read { offset, size: len });
                            } else {
                                out.extend_from_slice(
                                    &self.data[offset as usize..offset as usize + len],
                                );
                                self.selected = Some((offset + len as u64, end));
                            }
                        } else {
                            out.push(self.config.separator);
                            self.selected = None;
                            self.emitted += 1;
                        }
                        continue;
                    }
                    if let Some(&(start, end)) = self.rows.front() {
                        // A record too long for one output goes alone, a
                        // piece at a time; the rest go a reply's worth at once.
                        if end - start >= WORK as u64 {
                            self.rows.pop_front();
                            self.selected = Some((start, end));
                        } else if end - start < (output_end - out.len()) as u64 {
                            self.gather_records((output_end - out.len()) as u64);
                        } else {
                            break;
                        }
                        continue;
                    }
                    if self.emitted >= self.config.need || self.config.available == 0 {
                        self.phase = Phase::Done;
                        continue;
                    }
                    if self.config.mode == Mode::Range && output_end - out.len() < 21 {
                        break;
                    }
                    let randomized = self.config.repeat
                        || self.config.mode == Mode::Range && !self.config.ordered();
                    if self.indexed() && !(randomized && self.random.is_empty()) {
                        self.gather_rows(randomized)?;
                        continue;
                    }
                    let pick = if randomized {
                        let Some(pick) = self.random.pop_front() else {
                            let left = (self.config.need - self.emitted).min(DRAWS as u64);
                            self.draws(self.config.available, left as usize, false);
                            continue;
                        };
                        if pick >= self.config.available {
                            return Err(StreamError::new("shuf: random draw out of range"));
                        }
                        if !self.config.repeat && !self.seen.insert(pick) {
                            continue;
                        }
                        pick
                    } else if !self.order.is_empty() {
                        self.order[self.emitted as usize]
                    } else {
                        self.emitted
                    };
                    if self.config.mode == Mode::Range {
                        crate::commands::builtin::utils::integer::decimal(
                            self.config.low + pick,
                            false,
                            0,
                            out,
                        );
                        out.push(self.config.separator);
                        self.emitted += 1;
                    } else {
                        let (start, end) = self.spans[pick as usize];
                        self.selected = Some((u64::from(start), u64::from(end)));
                    }
                }
                Phase::Scatter => {
                    if self.at == self.data.len() {
                        self.phase = Phase::Flush(0);
                        continue;
                    }
                    if self.bucket.is_none() {
                        let Some(pick) = self.random.pop_front() else {
                            let rest = &self.data[self.at..];
                            let starts = memchr::memchr_iter(self.config.separator, rest).count()
                                + usize::from(rest.last() != Some(&self.config.separator));
                            self.draws(16, starts, false);
                            continue;
                        };
                        if pick >= 16 {
                            return Err(StreamError::new("shuf: random draw out of range"));
                        }
                        self.bucket = Some(pick as usize);
                        self.counts[pick as usize] += 1;
                    }
                    let bucket = self.bucket.unwrap();
                    let remaining = &self.data[self.at..];
                    let cut = memchr::memchr(self.config.separator, remaining);
                    let len = cut.map_or(remaining.len(), |at| at + 1).min(work.max(1));
                    self.parts[bucket].extend_from_slice(&remaining[..len]);
                    self.sizes[bucket] += len as u64;
                    self.at += len;
                    work = work.saturating_sub(len);
                    if cut == Some(len - 1) {
                        self.bucket = None;
                    }
                }
                Phase::Flush(at) => {
                    if at == 16 {
                        self.data.clear();
                        self.at = 0;
                        self.phase = Phase::Load;
                    } else if self.parts[at].is_empty()
                        || self.parts[at].len() < WORK && self.offset < self.config.size
                    {
                        self.phase = Phase::Flush(at + 1);
                    } else {
                        self.ask(Request::Write(at));
                    }
                }
            }
        }
        Ok(())
    }
}

impl Stream for Shuf {
    fn feed(&mut self, input: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        if !matches!(self.config.mode, Mode::Count | Mode::Index) {
            return Err(StreamError::new("shuf reads through requests"));
        }
        if let Some(&last) = input.last() {
            self.last = Some(last);
        }
        if self.config.mode == Mode::Index {
            if self.busy() {
                return Err(StreamError::new("shuf: drain before feeding input"));
            }
            self.data.extend_from_slice(input);
            self.phase = Phase::Index;
            return self.step(out);
        }
        self.count += memchr::memchr_iter(self.config.separator, input).count() as u64;
        self.offset += input.len() as u64;
        if let Some(&last) = input.last() {
            self.last = Some(last);
        }
        Ok(())
    }
    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if matches!(self.config.mode, Mode::Count | Mode::Index) {
            if self.last.is_some_and(|last| last != self.config.separator) {
                self.count += 1;
                if self.config.mode == Mode::Index {
                    out.extend_from_slice(&self.index_start.to_le_bytes());
                    out.extend_from_slice(&(self.offset - self.index_start).to_le_bytes());
                }
                self.last = None;
            }
            if self.config.mode == Mode::Count {
                crate::commands::builtin::utils::integer::decimal(self.count, false, 0, out);
            }
            Ok(())
        } else {
            self.step(out)
        }
    }
    fn busy(&self) -> bool {
        self.request.is_none() && !matches!(self.phase, Phase::Done)
    }
    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.step(out)
    }
    fn request(&mut self, data: &mut Vec<u8>) -> Option<Vec<u8>> {
        if self.taken {
            return None;
        }
        let request = self.request.as_ref()?;
        self.taken = true;
        let header = match *request {
            Request::Read { offset, size } => json!({"op":"read", "offset":offset, "size":size}),
            Request::Gather { ref windows, index } => {
                json!({"op":"gather", "windows":windows, "index":index})
            }
            Request::Words(count) => json!({"op":"words", "count":count}),
            Request::Swap { left, right } => json!({"op":"swap", "left":left, "right":right}),
            Request::Write(bucket) => {
                let len = self.parts[bucket].len().min(WORK);
                data.extend(self.parts[bucket].drain(..len));
                json!({"op":"write", "bucket":bucket})
            }
        };
        Some(serde_json::to_vec(&header).expect("shuf request serializes"))
    }
    fn respond(
        &mut self,
        _reply: &[u8],
        data: &[u8],
        out: &mut Vec<u8>,
    ) -> Result<(), StreamError> {
        match self
            .request
            .take()
            .ok_or_else(|| StreamError::new("shuf: no pending request"))?
        {
            Request::Words(count) => {
                self.drawing.take(data, count)?;
                self.make_draws();
            }
            Request::Gather { windows, index } => {
                if data.len() as u64 != windows.iter().map(|&(_, size)| size).sum::<u64>() {
                    return Err(StreamError::new("shuf: unexpected end of spool"));
                }
                if !index {
                    let mut at = 0;
                    for (_, size) in windows {
                        out.extend_from_slice(&data[at..at + size as usize]);
                        out.push(self.config.separator);
                        at += size as usize;
                        self.emitted += 1;
                    }
                    return Ok(());
                }
                for row in data.chunks_exact(16) {
                    let start = u64::from_le_bytes(row[..8].try_into().unwrap());
                    let len = u64::from_le_bytes(row[8..].try_into().unwrap());
                    let end = start
                        .checked_add(len)
                        .ok_or_else(|| StreamError::new("shuf: invalid index"))?;
                    self.rows.push_back((start, end));
                }
            }
            Request::Read { offset, size } => {
                if data.len() != size {
                    return Err(StreamError::new("shuf: unexpected end of spool"));
                }
                if matches!(self.phase, Phase::Emit) {
                    out.extend_from_slice(data);
                    let (_, end) = self.selected.unwrap();
                    self.selected = Some((offset + size as u64, end));
                    return Ok(());
                } else {
                    self.data.extend_from_slice(data);
                    self.offset += size as u64;
                    if self.config.mode == Mode::Scatter {
                        self.phase = Phase::Scatter;
                    }
                }
            }
            Request::Write(bucket) => self.phase = Phase::Flush(bucket),
            Request::Swap { .. } => {}
        }
        self.step(out)
    }
    fn metadata(&self, out: &mut Vec<u8>) {
        serde_json::to_writer(out, &self.counts).expect("shuf counts serialize");
    }
}

#[derive(Clone, Copy)]
struct Task {
    spool: u64,
    size: u64,
    available: u64,
    need: u64,
    depth: u8,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Stage {
    Next,
    Run,
    Index,
    Copy,
    Done,
}

enum Storage {
    Words(usize),
    Read {
        spool: u64,
        offset: u64,
        size: usize,
    },
    Write(u64),
    Close(u64),
}

/// One shuffle plan owns every spill decision; hosts only serve storage and RNG.
struct Plan {
    separator: u8,
    repeat: bool,
    tasks: Vec<Task>,
    task: Option<Task>,
    stage: Stage,
    active: Option<Shuf>,
    next_spool: u64,
    index: Option<u64>,
    buckets: [u64; 16],
    offset: u64,
    indexed: bool,
    close: Vec<u64>,
    pending: Option<Storage>,
    taken: bool,
    payload: Vec<u8>,
    drawing: Draws,
}

impl Plan {
    fn new(config: Config) -> Self {
        Self {
            separator: config.separator,
            repeat: config.repeat,
            tasks: vec![Task {
                spool: 0,
                size: config.size,
                available: config.available,
                need: config.need,
                depth: 0,
            }],
            task: None,
            stage: Stage::Next,
            active: None,
            next_spool: 2,
            index: None,
            buckets: [0; 16],
            offset: 0,
            indexed: false,
            close: Vec::new(),
            pending: None,
            taken: false,
            payload: Vec::new(),
            drawing: Draws::default(),
        }
    }
    fn spool(&mut self) -> u64 {
        let id = self.next_spool;
        self.next_spool += 1;
        id
    }
    fn ask(&mut self, request: Storage) {
        self.pending = Some(request);
        self.taken = false;
    }
    fn engine(&mut self, mode: Mode) {
        let task = self.task.unwrap();
        self.active = Some(create(Config {
            mode,
            separator: self.separator,
            size: task.size,
            available: task.available,
            need: task.need,
            repeat: self.repeat,
            low: 0,
            high: 0,
        }));
    }
    /// Draw the buckets a record that never scatters would have taken, so
    /// the source's next word matches a scatter that drew them.
    fn discard_draws(&mut self) {
        let words = self.drawing.make(&mut VecDeque::new());
        if words > 0 {
            self.ask(Storage::Words(words));
        }
    }
    fn retire(&mut self) {
        self.close.push(self.task.take().unwrap().spool);
        if let Some(index) = self.index.take() {
            self.close.push(index);
        }
        self.active = None;
        self.stage = Stage::Next;
    }
    fn step(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if let Some(spool) = self.close.pop() {
            self.ask(Storage::Close(spool));
            return Ok(());
        }
        match self.stage {
            Stage::Done => {}
            Stage::Next => {
                let Some(task) = self.tasks.pop() else {
                    self.stage = Stage::Done;
                    return Ok(());
                };
                self.task = Some(task);
                self.offset = 0;
                self.indexed = false;
                if task.need == 0 {
                    self.retire();
                } else if task.size <= MEMORY {
                    self.engine(if self.repeat {
                        Mode::Draw
                    } else {
                        Mode::Shuffle
                    });
                    self.stage = Stage::Run;
                } else if !self.repeat && task.available == 1 {
                    self.stage = Stage::Copy;
                    if task.depth < 4 {
                        self.drawing.start(16, usize::from(4 - task.depth), false);
                        self.discard_draws();
                    }
                } else if self.repeat || task.depth == 4 {
                    self.index = Some(self.spool());
                    self.engine(Mode::Index);
                    self.stage = Stage::Index;
                } else {
                    for at in 0..16 {
                        self.buckets[at] = self.spool();
                    }
                    self.engine(Mode::Scatter);
                    self.stage = Stage::Run;
                }
            }
            Stage::Run => {
                let engine = self.active.as_mut().unwrap();
                if engine.busy() {
                    return engine.drain(out);
                }
                if engine.config.mode == Mode::Scatter {
                    let task = self.task.unwrap();
                    let mut need = task.need;
                    let mut children = Vec::new();
                    for at in 0..16 {
                        let count = engine.counts[at];
                        let take = need.min(count);
                        need -= take;
                        if take == 0 {
                            self.close.push(self.buckets[at]);
                        } else {
                            children.push(Task {
                                spool: self.buckets[at],
                                size: engine.sizes[at],
                                available: count,
                                need: take,
                                depth: task.depth + 1,
                            });
                        }
                    }
                    self.tasks.extend(children.into_iter().rev());
                }
                self.retire();
            }
            Stage::Copy => {
                let task = self.task.unwrap();
                if self.offset == task.size {
                    self.retire();
                } else {
                    self.ask(Storage::Read {
                        spool: task.spool,
                        offset: self.offset,
                        size: (task.size - self.offset).min(WORK as u64) as usize,
                    });
                }
            }
            Stage::Index => {
                let task = self.task.unwrap();
                let engine = self.active.as_mut().unwrap();
                if engine.busy() {
                    engine.drain(&mut self.payload)?;
                } else if self.offset < task.size {
                    self.ask(Storage::Read {
                        spool: task.spool,
                        offset: self.offset,
                        size: (task.size - self.offset).min(WORK as u64) as usize,
                    });
                } else if !self.indexed {
                    engine.finish(&mut self.payload)?;
                    self.indexed = true;
                } else {
                    self.engine(Mode::Indexed);
                    self.stage = Stage::Run;
                }
                if !self.payload.is_empty() {
                    self.ask(Storage::Write(self.index.unwrap()));
                }
            }
        }
        Ok(())
    }
}

impl Stream for Plan {
    fn feed(&mut self, _input: &[u8], _out: &mut Vec<u8>) -> Result<(), StreamError> {
        Err(StreamError::new("shuf reads through requests"))
    }
    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.step(out)
    }
    fn busy(&self) -> bool {
        self.stage != Stage::Done
            && self.pending.is_none()
            && self
                .active
                .as_ref()
                .is_none_or(|engine| engine.request.is_none())
    }
    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.step(out)
    }
    fn request(&mut self, data: &mut Vec<u8>) -> Option<Vec<u8>> {
        if let Some(pending) = &self.pending {
            if self.taken {
                return None;
            }
            self.taken = true;
            let header = match *pending {
                Storage::Words(count) => json!({"op":"words", "count":count}),
                Storage::Read {
                    spool,
                    offset,
                    size,
                } => json!({"op":"read", "spool":spool, "offset":offset, "size":size}),
                Storage::Write(spool) => {
                    data.append(&mut self.payload);
                    json!({"op":"write", "spool":spool})
                }
                Storage::Close(spool) => json!({"op":"close", "spool":spool}),
            };
            return Some(serde_json::to_vec(&header).expect("shuf storage request serializes"));
        }
        let mut header: serde_json::Value =
            serde_json::from_slice(&self.active.as_mut()?.request(data)?)
                .expect("shuf request is JSON");
        let spool = match header["op"].as_str()? {
            "read" | "gather" => Some(if header["index"] == true {
                self.index.unwrap()
            } else {
                self.task.unwrap().spool
            }),
            "write" => Some(self.buckets[header["bucket"].as_u64().unwrap() as usize]),
            "swap" => self.index,
            _ => None,
        };
        if let Some(spool) = spool {
            header["spool"] = spool.into();
        }
        Some(serde_json::to_vec(&header).expect("shuf request serializes"))
    }
    fn respond(&mut self, reply: &[u8], data: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        match self.pending.take() {
            Some(Storage::Read { size, .. }) => {
                if data.len() != size {
                    return Err(StreamError::new("shuf: unexpected end of spool"));
                }
                self.offset += size as u64;
                if self.stage == Stage::Copy {
                    out.extend_from_slice(data);
                } else {
                    self.active
                        .as_mut()
                        .unwrap()
                        .feed(data, &mut self.payload)?;
                    if !self.payload.is_empty() {
                        self.ask(Storage::Write(self.index.unwrap()));
                    }
                }
                Ok(())
            }
            Some(Storage::Words(count)) => {
                self.drawing.take(data, count)?;
                self.discard_draws();
                Ok(())
            }
            Some(Storage::Write(_) | Storage::Close(_)) => Ok(()),
            None => self
                .active
                .as_mut()
                .ok_or_else(|| StreamError::new("shuf: no pending request"))?
                .respond(reply, data, out),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn drive(config: serde_json::Value, data: &[u8], index: &[u8]) -> (Vec<u8>, [Vec<u8>; 16]) {
        drive_stream(open(config.to_string().as_bytes()).unwrap(), data, index)
    }

    fn drive_stream(
        mut stream: Box<dyn Stream>,
        data: &[u8],
        index: &[u8],
    ) -> (Vec<u8>, [Vec<u8>; 16]) {
        let mut index = index.to_vec();
        let mut spools = std::collections::HashMap::from([(0, data.to_vec())]);
        let mut output = Vec::new();
        let mut buckets: [Vec<u8>; 16] = std::array::from_fn(|_| Vec::new());
        loop {
            while stream.busy() {
                let mut out = Vec::new();
                stream.drain(&mut out).unwrap();
                assert!(out.len() <= WORK);
                output.extend(out);
            }
            let mut payload = Vec::new();
            let Some(header) = stream.request(&mut payload) else {
                break;
            };
            assert!(payload.len() <= WORK);
            let request: serde_json::Value = serde_json::from_slice(&header).unwrap();
            let response = match request["op"].as_str().unwrap() {
                "read" | "gather" => {
                    let source = if let Some(id) = request["spool"].as_u64() {
                        spools.get(&id).unwrap().as_slice()
                    } else if request["index"] == true {
                        index.as_slice()
                    } else {
                        data
                    };
                    let windows = match request["windows"].as_array() {
                        Some(windows) => windows
                            .iter()
                            .map(|w| (w[0].clone(), w[1].clone()))
                            .collect(),
                        None => vec![(request["offset"].clone(), request["size"].clone())],
                    };
                    let mut read = Vec::new();
                    for (offset, size) in windows {
                        let offset = offset.as_u64().unwrap() as usize;
                        read.extend_from_slice(
                            &source[offset..offset + size.as_u64().unwrap() as usize],
                        );
                    }
                    read
                }
                "words" => vec![0; request["count"].as_u64().unwrap() as usize * 4],
                "swap" => {
                    let left = request["left"].as_u64().unwrap() as usize * 16;
                    let right = request["right"].as_u64().unwrap() as usize * 16;
                    let stored = if let Some(id) = request["spool"].as_u64() {
                        spools.get_mut(&id).unwrap()
                    } else {
                        &mut index
                    };
                    for byte in 0..16 {
                        stored.swap(left + byte, right + byte);
                    }
                    Vec::new()
                }
                "write" => {
                    if let Some(id) = request["spool"].as_u64() {
                        spools.entry(id).or_default().extend(payload);
                    } else {
                        buckets[request["bucket"].as_u64().unwrap() as usize].extend(payload);
                    }
                    Vec::new()
                }
                "close" => {
                    spools.remove(&request["spool"].as_u64().unwrap());
                    Vec::new()
                }
                _ => unreachable!(),
            };
            let mut out = Vec::new();
            stream.respond(b"{}", &response, &mut out).unwrap();
            assert!(out.len() <= WORK);
            output.extend(out);
        }
        (output, buckets)
    }

    #[test]
    fn record_plan_scattering_and_indexing_preserve_the_permutation() {
        let mut data = Vec::new();
        for byte in b"abc" {
            data.extend(std::iter::repeat_n(*byte, MEMORY as usize + 7));
            data.push(b'\n');
        }
        let config =
            json!({"mode":"records", "separator":10, "size":data.len(), "available":3, "need":"3"});
        let row = MEMORY as usize + 8;
        let expected = [&data[row..], &data[..row]].concat();
        assert_eq!(drive(config, &data, b"").0, expected);
        let config = json!({"mode":"records", "separator":10, "size":data.len(), "available":3, "need":"2", "repeat":true});
        assert_eq!(drive(config, &data, b"").0, data[..row].repeat(2));
        let config =
            json!({"mode":"records", "separator":10, "size":row, "available":1, "need":"1"});
        assert_eq!(drive(config, &data[..row], b"").0, data[..row]);
    }

    #[test]
    fn spilled_index_shuffle_keeps_the_injected_permutation_without_an_order_vector() {
        let config = json!({"mode":"indexed","separator":10,"size":3,"available":3,"need":"3"});
        let mut stream = create(serde_json::from_value(config).unwrap());
        stream.phase = Phase::Shuffle;
        stream.shuffle_left = 3;
        let mut index = Vec::new();
        for at in 0..3u64 {
            index.extend_from_slice(&at.to_le_bytes());
            index.extend_from_slice(&1u64.to_le_bytes());
        }
        assert_eq!(
            drive_stream(Box::new(stream), b"abc", &index).0,
            b"b\nc\na\n"
        );
        let config = json!({"mode":"indexed","separator":10,"available":MAX_LINES+1,"need":"1"});
        let mut stream = create(serde_json::from_value(config).unwrap());
        stream.drain(&mut Vec::new()).unwrap();
        assert!(stream.order.is_empty());
        assert!(matches!(stream.request, Some(Request::Words(_))));
    }

    /// The sequential twin of `random_below` in ids.py over a word source.
    fn random_below(words: &mut impl FnMut() -> u32, limit: u64) -> u64 {
        let bits = 64 - limit.leading_zeros();
        let width = words_for(limit) as u32;
        loop {
            let mut drawn = 0u64;
            for _ in 0..width {
                drawn = (drawn << 32) | u64::from(words());
            }
            let value = drawn >> (width * 32 - bits);
            if value < limit {
                return value;
            }
        }
    }

    fn source(mut state: u64) -> impl FnMut() -> u32 {
        move || {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state >> 16) as u32
        }
    }

    #[test]
    fn draws_take_the_words_random_below_takes_and_keep_a_surplus() {
        let cases = [
            (1u64, 40usize, false),
            (16, 300, false),
            (1000, 999, true),
            ((1 << 32) + 5, 12, true),
            ((1 << 32) - 1, 7, false),
            (u64::MAX, 9, false),
            (3 << 40, 50, false),
        ];
        for ((limit, count, descending), surplus) in cases.into_iter().zip([0, 3, 0, 1, 0, 64, 9]) {
            let mut reference = source(limit ^ 0x9e37_79b9);
            let mut taken = 0usize;
            let mut counted = || {
                taken += 1;
                reference()
            };
            let expected: Vec<u64> = (0..count as u64)
                .map(|at| random_below(&mut counted, if descending { limit - at } else { limit }))
                .collect();
            let mut host = source(limit ^ 0x9e37_79b9);
            let mut draws = Draws::default();
            draws.start(limit, count, descending);
            let mut made = VecDeque::new();
            let mut served = 0usize;
            loop {
                let want = draws.make(&mut made);
                if want == 0 {
                    break;
                }
                let data: Vec<u8> = (0..want + surplus)
                    .flat_map(|_| host().to_le_bytes())
                    .collect();
                draws.take(&data, want).unwrap();
                served += want + surplus;
            }
            assert_eq!(Vec::from(made), expected, "limit {limit}");
            if surplus == 0 {
                assert_eq!(served, taken, "limit {limit}");
            } else {
                assert_eq!(served - draws.words.len(), taken, "limit {limit}");
            }
        }
    }

    #[test]
    fn shuffle_and_draw_use_the_same_injected_indices() {
        let data = b"a\nb\nc\n";
        let config =
            json!({"mode":"shuffle", "separator":10,"size":data.len(),"available":3,"need":"3"});
        assert_eq!(drive(config, data, b"").0, b"b\nc\na\n");
        let config = json!({"mode":"draw", "separator":10,"size":data.len(),"available":3,"need":"5","repeat":true});
        assert_eq!(drive(config, data, b"").0, b"a\na\na\na\na\n");
    }

    #[test]
    fn output_windows_do_not_drop_a_range_pick() {
        let count = 10_000;
        let config = json!({"mode":"range","separator":0,"low":u64::MAX.to_string(),"high":u64::MAX.to_string(),"need":count.to_string(),"repeat":true});
        let expected = format!("{}\0", u64::MAX).repeat(count);
        assert_eq!(drive(config, b"", b"").0, expected.as_bytes());
    }

    #[test]
    fn only_a_range_past_what_shuf_holds_runs_out_of_memory() {
        let range = |high: u64, need: u64, repeat: bool| {
            json!({"mode":"range","separator":10,"low":"1","high":high.to_string(),
                "need":need.to_string(),"repeat":repeat})
            .to_string()
        };
        let most = MAX_HELD / ORDER_COST;
        for (high, need, repeat) in [
            (most, most, false),
            (u64::MAX, MAX_HELD / SEEN_COST, false),
            (2, u64::MAX, true),
        ] {
            assert!(open(range(high, need, repeat).as_bytes()).is_ok());
        }
        let refused = open(range(most + 1, most + 1, false).as_bytes()).err();
        assert_eq!(refused, Some(StreamError::new("shuf: memory exhausted")));
        for (available, need, ordered) in [(100_000_000, 3, false), (2_600_000, 2_600_000, true)] {
            let mut config: Config = serde_json::from_str(&range(available, need, false)).unwrap();
            config.available = available;
            assert_eq!(config.ordered(), ordered, "{available} {need}");
        }
        let records = json!({"mode":"records","separator":10,"size":1,
            "available":MAX_LINES + 1,"need":(MAX_LINES + 1).to_string()});
        assert!(open(records.to_string().as_bytes()).is_ok());
    }

    #[test]
    fn a_range_past_a_million_values_is_one_permutation() {
        let count = MAX_LINES + 1;
        let config = json!({"mode":"range","separator":10,"low":"1","high":count.to_string(),
            "need":count.to_string(),"repeat":false});
        let (out, _) = drive(config, b"", b"");
        let mut values: Vec<u64> = out
            .split(|byte| *byte == b'\n')
            .filter(|line| !line.is_empty())
            .map(|line| std::str::from_utf8(line).unwrap().parse().unwrap())
            .collect();
        values.sort_unstable();
        assert!(values.iter().copied().eq(1..=count));
    }

    #[test]
    fn scatter_carries_only_a_bucket_across_a_large_record() {
        let mut data = vec![b'x'; 3 * WORK + 7];
        data.extend_from_slice(b"\n\nend\n");
        let config = json!({"mode":"scatter", "separator":10,"size":data.len()});
        let (out, buckets) = drive(config, &data, b"");
        assert!(out.is_empty());
        assert_eq!(buckets[0], data);
        assert!(buckets[1..].iter().all(Vec::is_empty));
    }

    #[test]
    fn indexed_records_keep_embedded_separators_and_stream_large_records() {
        let data = b"one\ntwo\0three".repeat(WORK);
        let mut index = Vec::new();
        index.extend_from_slice(&0u64.to_le_bytes());
        index.extend_from_slice(&(data.len() as u64).to_le_bytes());
        let config =
            json!({"mode":"indexed","separator":10,"size":data.len(),"available":1,"need":"1"});
        let mut expected = data.clone();
        expected.push(b'\n');
        assert_eq!(drive(config, &data, &index).0, expected);
    }

    #[test]
    fn index_and_count_are_independent_of_input_splits() {
        let input = b"\0x\0\xfflast";
        for width in 1..=input.len() {
            let chunks: Vec<_> = input.chunks(width).collect();
            assert_eq!(
                crate::run("shuf", r#"{"mode":"count","separator":0}"#, &chunks).0,
                b"3"
            );
            let mut expected = Vec::new();
            for (start, len) in [(0u64, 0u64), (1, 1), (3, 5)] {
                expected.extend_from_slice(&start.to_le_bytes());
                expected.extend_from_slice(&len.to_le_bytes());
            }
            assert_eq!(
                crate::run("shuf", r#"{"mode":"index","separator":0}"#, &chunks).0,
                expected
            );
        }
    }
}
