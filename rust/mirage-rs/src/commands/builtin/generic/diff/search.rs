// Adapted from similar 3.2.0 (src/algorithms/myers.rs, preflight.rs and
// compact.rs), whose Myers search follows the one in diffy by Brandon Williams.
// https://github.com/mitsuhiko/similar
// Licensed under Apache-2.0. See licenses/third_party/similar.txt. Altered: it
// reads lines as numbers, keeps the ranges left to search on a stack of its own
// and pauses after each slice of work.

//! The changes between two inputs whose lines are numbers, equal where the
//! lines are: what similar's `capture_diff` reports, found a slice of work
//! at a time, so a long search never holds its host.

use std::ops::{Index, IndexMut, Range};

use similar::DiffOp;
use similar::algorithms::{Capture, DiffHook, Replace};

use crate::task::pause;

/// The lines read and diagonals stepped between two turns of the host.
const SLICE: usize = 1 << 14;

/// The edits a search takes before it settles for a split that is only good,
/// and the fewest it may take before it settles for the best it has.
const PATIENCE: usize = 256;
/// What makes a split good: matching lines in a row, and the lines passed
/// for each edit.
const LONG_RUN: usize = 20;
const LINES_PER_EDIT: usize = 4;

/// A side this short is matched against a side this long line by line, unless
/// the two make more pairs than this.
const SHORT_SIDE: usize = 64;
const LONG_SIDE: usize = 512;
const PAIRS: usize = 64_000_000;

/// The lines one side may run ahead at the front of a range, and the matching
/// lines in a row that show it did.
const AHEAD: usize = 4;
const AHEAD_RUN: usize = 96;

/// The lines each side needs before the ones that would mislead a search are
/// left out of it, and the first lines looked at to see that neither side
/// merely runs ahead.
const REDUCED: usize = 512;
const PROBED: usize = 9;
/// How often the other side may hold a line that is kept unweighed, the lines
/// around another that weigh it, and how far those with no match must
/// outnumber the rest to leave it out.
const COMMON: usize = 1024;
const NEARBY: usize = 100;
const OUTNUMBERED: usize = 4;

/// The work done since the host last had its turn.
#[derive(Default)]
pub(super) struct Pace(usize);

impl Pace {
    /// Count `work` more, and give the host its turn once it makes a slice.
    pub(super) async fn spend(&mut self, work: usize) {
        self.0 += work;
        if self.0 >= SLICE {
            self.0 = 0;
            pause().await;
        }
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Equal,
    Delete,
    Insert,
}

/// `len` lines kept, deleted or inserted; a deletion stands before the new
/// line `new`, an insertion before the old line `old`.
#[derive(Clone, Copy)]
struct Edit {
    kind: Kind,
    old: usize,
    new: usize,
    len: usize,
}

impl Edit {
    fn old_lines(&self) -> Range<usize> {
        let len = if self.kind == Kind::Insert {
            0
        } else {
            self.len
        };
        self.old..self.old + len
    }

    fn new_lines(&self) -> Range<usize> {
        let len = if self.kind == Kind::Delete {
            0
        } else {
            self.len
        };
        self.new..self.new + len
    }
}

fn push(edits: &mut Vec<Edit>, kind: Kind, old: usize, new: usize, len: usize) {
    if len > 0 {
        edits.push(Edit {
            kind,
            old,
            new,
            len,
        });
    }
}

/// How many lines two sides share at their start.
fn matching(old: &[u32], new: &[u32]) -> usize {
    old.iter().zip(new).take_while(|(a, b)| a == b).count()
}

/// How many lines two sides share at their end.
fn matching_end(old: &[u32], new: &[u32]) -> usize {
    let pairs = old.iter().rev().zip(new.iter().rev());
    pairs.take_while(|(a, b)| a == b).count()
}

/// The furthest old line each diagonal has reached from one end.
struct Reach {
    middle: usize,
    lines: Vec<usize>,
}

impl Reach {
    fn new() -> Self {
        Reach {
            middle: PATIENCE,
            lines: vec![0; 2 * PATIENCE + 1],
        }
    }

    /// Hold the diagonals `edits` edits reach, and one more on each side.
    fn hold(&mut self, edits: usize) {
        if edits < self.middle {
            return;
        }
        let middle = 2 * (edits + 1);
        let mut lines = vec![0; 2 * middle + 1];
        lines[middle - self.middle..=middle + self.middle].copy_from_slice(&self.lines);
        *self = Reach { middle, lines };
    }

    /// The point furthest from the end after `edits` edits, kept inside a
    /// range of `old` by `new` lines.
    fn furthest(&self, edits: usize, old: usize, new: usize) -> Option<(usize, usize)> {
        let mut best: Option<(usize, usize)> = None;
        for step in 0..=edits {
            let diagonal = edits as isize - 2 * step as isize;
            let least = diagonal.max(0);
            let most = (new as isize + diagonal).min(old as isize);
            if least > most {
                continue;
            }
            let line = (self[diagonal] as isize).clamp(least, most);
            let point = (line as usize, (line - diagonal) as usize);
            if point != (0, 0)
                && point != (old, new)
                && best.is_none_or(|best| point.0 + point.1 > best.0 + best.1)
            {
                best = Some(point);
            }
        }
        best
    }
}

impl Index<isize> for Reach {
    type Output = usize;
    fn index(&self, diagonal: isize) -> &usize {
        &self.lines[(self.middle as isize + diagonal) as usize]
    }
}

impl IndexMut<isize> for Reach {
    fn index_mut(&mut self, diagonal: isize) -> &mut usize {
        &mut self.lines[(self.middle as isize + diagonal) as usize]
    }
}

/// Where a range splits in two, and whether each part is searched for its
/// fewest edits: a part the search already crossed is, the rest may settle.
#[derive(Clone, Copy)]
struct Split {
    old: usize,
    new: usize,
    exact: [bool; 2],
}

enum Task {
    Range {
        old: Range<usize>,
        new: Range<usize>,
        exact: bool,
    },
    /// The matching lines after a range, which go out once it has.
    Equal { old: usize, new: usize, len: usize },
}

/// What a line's count on the other side makes of it: none leaves it out, a
/// few keep it, and many leave it to the lines around it.
#[derive(Clone, Copy, PartialEq)]
enum Worth {
    Drop,
    Keep,
    Weigh,
}

/// The tables a search works in, for lines numbered below a bound.
pub(super) struct Search {
    forward: Reach,
    backward: Reach,
    numbers: usize,
    /// How many of a range's old and new lines carry each number, all zero
    /// between ranges; empty until a range needs it.
    counts: Vec<[u32; 2]>,
}

impl Search {
    /// The tables for lines numbered below `numbers`.
    pub(super) fn new(numbers: usize) -> Self {
        Search {
            forward: Reach::new(),
            backward: Reach::new(),
            numbers,
            counts: Vec::new(),
        }
    }

    /// The changes that turn the old lines of one range into the new lines of
    /// the other.
    pub(super) async fn changes(
        &mut self,
        old: &[u32],
        old_lines: Range<usize>,
        new: &[u32],
        new_lines: Range<usize>,
        pace: &mut Pace,
    ) -> Vec<DiffOp> {
        let (mut from, mut to) = (old_lines, new_lines);
        let mut edits = Vec::new();
        let front = matching(&old[from.clone()], &new[to.clone()]);
        push(&mut edits, Kind::Equal, from.start, to.start, front);
        (from.start, to.start) = (from.start + front, to.start + front);
        let back = matching_end(&old[from.clone()], &new[to.clone()]);
        (from.end, to.end) = (from.end - back, to.end - back);
        pace.spend(front + back).await;
        let (old_side, new_side) = (&old[from.clone()], &new[to.clone()]);
        match self.kept(old_side, new_side, pace).await {
            Some(kept) => {
                let lines = [
                    kept[0].iter().map(|at| old_side[*at]).collect::<Vec<_>>(),
                    kept[1].iter().map(|at| new_side[*at]).collect::<Vec<_>>(),
                ];
                let mut found = Vec::new();
                let whole = (0..lines[0].len(), 0..lines[1].len());
                self.run(&lines[0], whole.0, &lines[1], whole.1, &mut found, pace)
                    .await;
                restored(&found, &kept, from.clone(), to.clone(), &mut edits, pace).await;
            }
            None => {
                self.run(old, from.clone(), new, to.clone(), &mut edits, pace)
                    .await;
            }
        }
        push(&mut edits, Kind::Equal, from.end, to.end, back);
        let edits = joined(edits, old, new, pace).await;
        let mut script = Replace::new(Capture::new());
        for edit in edits {
            let Ok(()) = match edit.kind {
                Kind::Equal => script.equal(edit.old, edit.new, edit.len),
                Kind::Delete => script.delete(edit.old, edit.len, edit.new),
                Kind::Insert => script.insert(edit.old, edit.new, edit.len),
            };
            pace.spend(1).await;
        }
        let Ok(()) = script.finish();
        script.into_inner().into_ops()
    }

    /// The lines of each side worth searching, by where they stand. A line
    /// the other side lacks matches nothing, and one it holds many times would
    /// pair by chance where the lines around it match nothing. None when every
    /// line is worth it, or the sides are too short for leaving any out to pay.
    async fn kept(&mut self, old: &[u32], new: &[u32], pace: &mut Pace) -> Option<[Vec<usize>; 2]> {
        let (last_old, last_new) = (old.len().checked_sub(1)?, new.len().checked_sub(1)?);
        if old.len().min(new.len()) < REDUCED
            || (0..PROBED).any(|at| {
                old[0] == new[at]
                    || old[at] == new[0]
                    || old[last_old] == new[last_new - at]
                    || old[last_old - at] == new[last_new]
            })
        {
            return None;
        }
        self.counts.resize(self.numbers, [0; 2]);
        for (side, lines) in [old, new].into_iter().enumerate() {
            for part in lines.chunks(SLICE) {
                for line in part {
                    self.counts[*line as usize][side] += 1;
                }
                pace.spend(part.len()).await;
            }
        }
        let kept = [
            self.kept_of(old, 1, pace).await,
            self.kept_of(new, 0, pace).await,
        ];
        for part in old.chunks(SLICE).chain(new.chunks(SLICE)) {
            for line in part {
                self.counts[*line as usize] = [0; 2];
            }
            pace.spend(part.len()).await;
        }
        (kept[0].len() < old.len() || kept[1].len() < new.len()).then_some(kept)
    }

    /// The lines of one side worth searching, `other` naming the other side.
    async fn kept_of(&self, lines: &[u32], other: usize, pace: &mut Pace) -> Vec<usize> {
        let many = lines.len().isqrt().clamp(1, COMMON);
        let mut worth = Vec::with_capacity(lines.len());
        for part in lines.chunks(SLICE) {
            worth.extend(
                part.iter()
                    .map(|line| match self.counts[*line as usize][other] {
                        0 => Worth::Drop,
                        count if (count as usize) < many => Worth::Keep,
                        _ => Worth::Weigh,
                    }),
            );
            pace.spend(part.len()).await;
        }
        let mut kept = Vec::new();
        for (at, line) in worth.iter().enumerate() {
            if *line == Worth::Keep || (*line == Worth::Weigh && !misleads(&worth, at)) {
                kept.push(at);
            }
            pace.spend(if *line == Worth::Weigh { NEARBY } else { 1 })
                .await;
        }
        kept
    }

    /// Search the ranges of one comparison, adding what each finds to `edits`
    /// in order.
    async fn run(
        &mut self,
        old: &[u32],
        old_lines: Range<usize>,
        new: &[u32],
        new_lines: Range<usize>,
        edits: &mut Vec<Edit>,
        pace: &mut Pace,
    ) {
        let mut tasks = vec![Task::Range {
            old: old_lines,
            new: new_lines,
            exact: false,
        }];
        while let Some(task) = tasks.pop() {
            let (mut from, mut to, exact) = match task {
                Task::Range { old, new, exact } => (old, new, exact),
                Task::Equal { old, new, len } => {
                    push(edits, Kind::Equal, old, new, len);
                    continue;
                }
            };
            let front = matching(&old[from.clone()], &new[to.clone()]);
            push(edits, Kind::Equal, from.start, to.start, front);
            (from.start, to.start) = (from.start + front, to.start + front);
            let back = matching_end(&old[from.clone()], &new[to.clone()]);
            (from.end, to.end) = (from.end - back, to.end - back);
            tasks.push(Task::Equal {
                old: from.end,
                new: to.end,
                len: back,
            });
            let mut read = 1 + front + back;
            while let Some(run) = caught_up(old, &mut from, new, &mut to, edits) {
                read += run;
            }
            pace.spend(read).await;
            if !from.is_empty() && !to.is_empty() {
                if by_pairs(old, &from, new, &to, edits, pace).await {
                    continue;
                }
                let sides = (&old[from.clone()], &new[to.clone()]);
                if let Some(split) = self.split(sides.0, sides.1, exact, pace).await {
                    let at = (from.start + split.old, to.start + split.new);
                    tasks.push(Task::Range {
                        old: at.0..from.end,
                        new: at.1..to.end,
                        exact: split.exact[1],
                    });
                    tasks.push(Task::Range {
                        old: from.start..at.0,
                        new: to.start..at.1,
                        exact: split.exact[0],
                    });
                    continue;
                }
            }
            push(edits, Kind::Delete, from.start, to.start, from.len());
            push(edits, Kind::Insert, from.start, to.start, to.len());
        }
    }

    /// Where the paths with the fewest edits from either end of a range meet.
    /// Past `PATIENCE` edits, unless it has to be exact, a point behind a long
    /// run of matching lines will do, and past the root of the range's lines
    /// the furthest point reached.
    async fn split(
        &mut self,
        old: &[u32],
        new: &[u32],
        exact: bool,
        pace: &mut Pace,
    ) -> Option<Split> {
        let Search {
            forward, backward, ..
        } = self;
        let (n, m) = (old.len(), new.len());
        let delta = n as isize - m as isize;
        let odd = delta & 1 == 1;
        let most = if exact {
            usize::MAX
        } else {
            (n + m).isqrt().max(PATIENCE)
        };
        forward[1] = 0;
        backward[1] = 0;
        for edits in 0..=(n + m).div_ceil(2) {
            forward.hold(edits);
            backward.hold(edits);
            let settling = !exact && edits > PATIENCE;
            let mut good: Option<(usize, Split)> = None;
            let mut read = 0;
            for step in 0..=edits {
                let k = edits as isize - 2 * step as isize;
                let from = if step == edits || (step > 0 && forward[k - 1] < forward[k + 1]) {
                    forward[k + 1]
                } else {
                    forward[k - 1] + 1
                };
                let at = (from as isize - k) as usize;
                let run = if from < n && at < m {
                    matching(&old[from..], &new[at..])
                } else {
                    0
                };
                let to = from + run;
                forward[k] = to;
                read += 1 + run;
                if odd && (k - delta).unsigned_abs() < edits && to + backward[delta - k] >= n {
                    return Some(Split {
                        old: from,
                        new: at,
                        exact: [true; 2],
                    });
                }
                if settling && run >= LONG_RUN && to < n && at < m && (from, at) != (0, 0) {
                    let passed = (to + at).saturating_sub(k.unsigned_abs());
                    if passed > LINES_PER_EDIT * edits && good.is_none_or(|best| passed > best.0) {
                        let split = Split {
                            old: from,
                            new: at,
                            exact: [true, false],
                        };
                        good = Some((passed, split));
                    }
                }
            }
            for step in 0..=edits {
                let k = edits as isize - 2 * step as isize;
                let from = if step == edits || (step > 0 && backward[k - 1] < backward[k + 1]) {
                    backward[k + 1]
                } else {
                    backward[k - 1] + 1
                };
                let at = (from as isize - k) as usize;
                let run = if from < n && at < m {
                    matching_end(&old[..n - from], &new[..m - at])
                } else {
                    0
                };
                let (to, at) = (from + run, at + run);
                backward[k] = to;
                read += 1 + run;
                if !odd && (k - delta).unsigned_abs() <= edits && to + forward[delta - k] >= n {
                    return Some(Split {
                        old: n - to,
                        new: m - at,
                        exact: [true; 2],
                    });
                }
                if settling && run >= LONG_RUN && to < n && at < m {
                    let passed = (to + at).saturating_sub(k.unsigned_abs());
                    if passed > LINES_PER_EDIT * edits && good.is_none_or(|best| passed > best.0) {
                        let split = Split {
                            old: n - to,
                            new: m - at,
                            exact: [false, true],
                        };
                        good = Some((passed, split));
                    }
                }
            }
            if let Some((_, split)) = good {
                return Some(split);
            }
            if edits >= most {
                let passed = |point: (usize, usize)| point.0 + point.1;
                let ahead = forward.furthest(edits, n, m);
                let behind = backward.furthest(edits, n, m);
                return match (ahead, behind) {
                    (Some(ahead), behind)
                        if behind.is_none_or(|behind| passed(ahead) > passed(behind)) =>
                    {
                        Some(Split {
                            old: ahead.0,
                            new: ahead.1,
                            exact: [true, false],
                        })
                    }
                    (_, behind) => behind.map(|behind| Split {
                        old: n - behind.0,
                        new: m - behind.1,
                        exact: [false, true],
                    }),
                };
            }
            pace.spend(read).await;
        }
        None
    }
}

/// Whether a line many others equal stands among lines that match nothing,
/// where pairing it would only break up a change.
fn misleads(worth: &[Worth], at: usize) -> bool {
    let around = |lines: &mut dyn Iterator<Item = &Worth>| {
        let mut seen = [0; 2];
        for line in lines.take(NEARBY).take_while(|line| **line != Worth::Keep) {
            seen[usize::from(*line == Worth::Weigh)] += 1;
        }
        seen
    };
    let before = around(&mut worth[..at].iter().rev());
    if before[0] == 0 {
        return false;
    }
    let after = around(&mut worth[at + 1..].iter());
    if after[0] == 0 {
        return false;
    }
    let weighed = before[1] + after[1] + 1;
    weighed * OUTNUMBERED < weighed + before[0] + after[0]
}

/// The whole ranges' edits, from the matches found among the lines `kept`:
/// what stands between two matches was deleted and inserted.
async fn restored(
    found: &[Edit],
    kept: &[Vec<usize>; 2],
    old_lines: Range<usize>,
    new_lines: Range<usize>,
    edits: &mut Vec<Edit>,
    pace: &mut Pace,
) {
    let mut at = (old_lines.start, new_lines.start);
    let mut change = |edits: &mut Vec<Edit>, to: (usize, usize), run: usize| {
        push(edits, Kind::Delete, at.0, at.1, to.0 - at.0);
        push(edits, Kind::Insert, to.0, at.1, to.1 - at.1);
        push(edits, Kind::Equal, to.0, to.1, run);
        at = (to.0 + run, to.1 + run);
    };
    for edit in found.iter().filter(|edit| edit.kind == Kind::Equal) {
        let olds = &kept[0][edit.old..edit.old + edit.len];
        let news = &kept[1][edit.new..edit.new + edit.len];
        let mut done = 0;
        while done < edit.len {
            let run = (done..edit.len)
                .take_while(|next| {
                    olds[*next] - olds[done] == next - done
                        && news[*next] - news[done] == next - done
                })
                .count();
            let to = (old_lines.start + olds[done], new_lines.start + news[done]);
            change(edits, to, run);
            done += run;
        }
        pace.spend(edit.len).await;
    }
    change(edits, (old_lines.end, new_lines.end), 0);
}

/// Take off the front of a range whose longer side runs a few lines ahead of
/// the other and then matches it for long; how many lines matched.
fn caught_up(
    old: &[u32],
    from: &mut Range<usize>,
    new: &[u32],
    to: &mut Range<usize>,
    edits: &mut Vec<Edit>,
) -> Option<usize> {
    let (short, long) = (from.len().min(to.len()), from.len().max(to.len()));
    if short <= AHEAD_RUN || long < 2 * short {
        return None;
    }
    let ahead = |skip: usize| {
        if to.len() > from.len() {
            (0, skip)
        } else {
            (skip, 0)
        }
    };
    let mut best = (0, AHEAD_RUN - 1);
    for skip in 1..=AHEAD {
        let by = ahead(skip);
        let run = matching(
            &old[from.start + by.0..from.end],
            &new[to.start + by.1..to.end],
        );
        if run > best.1 {
            best = (skip, run);
        }
        if run >= 8 * AHEAD_RUN {
            break;
        }
    }
    let (skip, run) = best;
    if skip == 0 {
        return None;
    }
    let by = ahead(skip);
    push(edits, Kind::Delete, from.start, to.start, by.0);
    push(edits, Kind::Insert, from.start, to.start, by.1);
    (from.start, to.start) = (from.start + by.0, to.start + by.1);
    push(edits, Kind::Equal, from.start, to.start, run);
    (from.start, to.start) = (from.start + run, to.start + run);
    Some(run)
}

/// Match a short side against a long one by the longest run of lines they
/// share in order, from a table of every pair; false when the range has no
/// such sides.
async fn by_pairs(
    old: &[u32],
    from: &Range<usize>,
    new: &[u32],
    to: &Range<usize>,
    edits: &mut Vec<Edit>,
    pace: &mut Pace,
) -> bool {
    let old_short = from.len() <= to.len();
    let (short, long) = if old_short {
        (&old[from.clone()], &new[to.clone()])
    } else {
        (&new[to.clone()], &old[from.clone()])
    };
    if short.len() > SHORT_SIDE
        || long.len() < LONG_SIDE
        || short.len().saturating_mul(long.len()) > PAIRS
    {
        return false;
    }
    // The most lines `short[i..]` and `long[j..]` share, at `i * width + j`.
    let width = long.len() + 1;
    let mut shared = vec![0u8; (short.len() + 1) * width];
    for (i, line) in short.iter().enumerate().rev() {
        let (row, below) = shared[i * width..].split_at_mut(width);
        for (j, other) in long.iter().enumerate().rev() {
            row[j] = if line == other {
                below[j + 1] + 1
            } else {
                below[j].max(row[j + 1])
            };
        }
        pace.spend(long.len()).await;
    }
    let (short_kind, long_kind) = if old_short {
        (Kind::Delete, Kind::Insert)
    } else {
        (Kind::Insert, Kind::Delete)
    };
    let point = |i: usize, j: usize| {
        let (o, n) = if old_short { (i, j) } else { (j, i) };
        (from.start + o, to.start + n)
    };
    let (mut i, mut j) = (0, 0);
    let mut run: Option<Edit> = None;
    while i < short.len() && j < long.len() {
        let (here, below) = (i * width + j, (i + 1) * width + j);
        let kind = if short[i] == long[j] && shared[here] == shared[below + 1] + 1 {
            Kind::Equal
        } else if shared[below] >= shared[here + 1] {
            short_kind
        } else {
            long_kind
        };
        match &mut run {
            Some(run) if run.kind == kind => run.len += 1,
            _ => {
                edits.extend(run);
                let (old, new) = point(i, j);
                run = Some(Edit {
                    kind,
                    old,
                    new,
                    len: 1,
                });
            }
        }
        i += usize::from(kind != long_kind);
        j += usize::from(kind != short_kind);
    }
    edits.extend(run);
    let (old, new) = point(i, j);
    push(edits, short_kind, old, new, short.len() - i);
    push(edits, long_kind, old, new, long.len() - j);
    pace.spend(long.len()).await;
    true
}

/// A script split at the edit being moved, which stands last in `after`.
struct Script {
    before: Vec<Edit>,
    after: Vec<Edit>,
}

/// An insertion and a deletion side by side, `second` moved ahead of `first`.
fn swapped(mut first: Edit, mut second: Edit) -> (Edit, Edit) {
    let start = (first.old, first.new);
    let end = (second.old_lines().end, second.new_lines().end);
    match first.kind {
        Kind::Insert => (second.new, first.old) = (start.1, end.0),
        _ => (second.old, first.new) = (start.0, end.1),
    }
    (second, first)
}

/// Whether the edit past the matching lines beside a deletion is another
/// one, which it joins by moving over them.
fn deletion_past(edits: &[Edit]) -> bool {
    edits.len() > 1 && edits[edits.len() - 2].kind == Kind::Delete
}

impl Script {
    /// Move the edit up over the matching lines it can trade places with,
    /// joining what it meets.
    async fn up(&mut self, old: &[u32], new: &[u32], pace: &mut Pace) {
        let Some(mut this) = self.after.pop() else {
            return;
        };
        while let Some(&prev) = self.before.last() {
            if prev.kind == this.kind {
                self.before.pop();
                this = Edit {
                    len: prev.len + this.len,
                    ..prev
                };
                continue;
            }
            if prev.kind != Kind::Equal {
                self.before.pop();
                let (first, second) = swapped(prev, this);
                this = first;
                self.after.push(second);
                continue;
            }
            if this.kind == Kind::Delete && !deletion_past(&self.before) {
                break;
            }
            let (olds, news) = if this.kind == Kind::Insert {
                (prev.old_lines(), this.new_lines())
            } else {
                (this.old_lines(), prev.new_lines())
            };
            let run = matching_end(&old[olds.clone()], &new[news.clone()]);
            pace.spend(1 + run).await;
            if run == 0 {
                break;
            }
            match self.after.last_mut() {
                Some(next) if next.kind == Kind::Equal => {
                    (next.old, next.new) = (next.old - run, next.new - run);
                    next.len += run;
                }
                _ => push(
                    &mut self.after,
                    Kind::Equal,
                    olds.end - run,
                    news.end - run,
                    run,
                ),
            }
            (this.old, this.new) = (this.old - run, this.new - run);
            self.before.pop();
            push(
                &mut self.before,
                Kind::Equal,
                prev.old,
                prev.new,
                prev.len - run,
            );
        }
        self.after.push(this);
    }

    /// Move the edit down the same way.
    async fn down(&mut self, old: &[u32], new: &[u32], pace: &mut Pace) {
        let Some(mut this) = self.after.pop() else {
            return;
        };
        while let Some(&next) = self.after.last() {
            if next.kind == this.kind {
                self.after.pop();
                this.len += next.len;
                continue;
            }
            if next.kind != Kind::Equal {
                self.after.pop();
                let (first, second) = swapped(this, next);
                self.before.push(first);
                this = second;
                continue;
            }
            if this.kind == Kind::Delete && !deletion_past(&self.after) {
                break;
            }
            let (olds, news) = if this.kind == Kind::Insert {
                (next.old_lines(), this.new_lines())
            } else {
                (this.old_lines(), next.new_lines())
            };
            let run = matching(&old[olds.clone()], &new[news]);
            pace.spend(1 + run).await;
            if run == 0 {
                break;
            }
            match self.before.last_mut() {
                Some(prev) if prev.kind == Kind::Equal => prev.len += run,
                _ => push(&mut self.before, Kind::Equal, olds.start, this.new, run),
            }
            (this.old, this.new) = (this.old + run, this.new + run);
            self.after.pop();
            push(
                &mut self.after,
                Kind::Equal,
                next.old + run,
                next.new + run,
                next.len - run,
            );
        }
        self.after.push(this);
    }
}

/// The edits with each deletion, then each insertion, moved up and back down
/// as far as the lines around it allow, so the ones that can meet are one.
async fn joined(mut edits: Vec<Edit>, old: &[u32], new: &[u32], pace: &mut Pace) -> Vec<Edit> {
    for kind in [Kind::Delete, Kind::Insert] {
        edits.reverse();
        let mut script = Script {
            before: Vec::with_capacity(edits.len()),
            after: edits,
        };
        while let Some(edit) = script.after.last() {
            if edit.kind == kind {
                script.up(old, new, pace).await;
                script.down(old, new, pace).await;
            }
            script.before.extend(script.after.pop());
            pace.spend(1).await;
        }
        edits = script.before;
    }
    let mut at = edits.first().map_or((0, 0), |edit| (edit.old, edit.new));
    for edit in &mut edits {
        match edit.kind {
            Kind::Equal => {}
            Kind::Delete => edit.new = at.1,
            Kind::Insert => edit.old = at.0,
        }
        at = (edit.old_lines().end, edit.new_lines().end);
    }
    edits
}

#[cfg(test)]
mod tests {
    use std::pin::pin;
    use std::task::{Context, Poll, Waker};

    use similar::{Algorithm, capture_diff};

    use super::*;

    struct Random(u64);

    impl Random {
        fn below(&mut self, bound: usize) -> usize {
            self.0 = self
                .0
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            (self.0 >> 33) as usize % bound.max(1)
        }

        fn lines(&mut self, len: usize, kinds: usize) -> Vec<u32> {
            (0..len).map(|_| self.below(kinds) as u32).collect()
        }

        /// `lines` after a few runs of them were dropped, repeated, moved or
        /// written over.
        fn edited(&mut self, lines: &[u32], kinds: usize) -> Vec<u32> {
            let mut lines = lines.to_vec();
            for _ in 0..1 + self.below(40) {
                let at = self.below(lines.len() + 1);
                let to = (at + self.below(30)).min(lines.len());
                match self.below(4) {
                    0 => drop(lines.drain(at..to)),
                    1 => {
                        let run = lines[at..to].to_vec();
                        let at = self.below(lines.len() + 1);
                        lines.splice(at..at, run);
                    }
                    2 => {
                        let run: Vec<u32> = lines.drain(at..to).collect();
                        let at = self.below(lines.len() + 1);
                        lines.splice(at..at, run);
                    }
                    _ => {
                        let run = self.lines(30, kinds);
                        lines.splice(at..to, run);
                    }
                }
            }
            lines
        }

        fn pair(&mut self, shape: usize) -> (Vec<u32>, Vec<u32>) {
            match shape {
                // Short and noisy, where one line pairs with several others.
                0 => {
                    let kinds = 1 + self.below(25);
                    let lens = (self.below(60), self.below(60));
                    (self.lines(lens.0, kinds), self.lines(lens.1, kinds))
                }
                // One input edited into the other, its lines rare or common.
                1 => {
                    let kinds = [3, 20, 200, 100_000][self.below(4)];
                    let len = 100 + self.below(2000);
                    let old = self.lines(len, kinds);
                    let new = self.edited(&old, kinds);
                    (old, new)
                }
                // A side short enough to match by pairs.
                2 => {
                    let kinds = [2, 10, 100][self.below(3)];
                    let lens = (1 + self.below(70), 400 + self.below(1500));
                    let sides = (self.lines(lens.0, kinds), self.lines(lens.1, kinds));
                    if self.below(2) == 0 {
                        sides
                    } else {
                        (sides.1, sides.0)
                    }
                }
                // A side that runs a few lines ahead and on past the other.
                3 => {
                    let kinds = [4, 1000][self.below(2)];
                    let len = 90 + self.below(1200);
                    let old = self.lines(len, kinds);
                    let ahead = self.below(6);
                    let mut new = self.lines(ahead, kinds);
                    new.extend_from_slice(&old[..len - self.below(80)]);
                    new.extend(self.lines(len + 200, kinds));
                    if self.below(2) == 0 {
                        (old, new)
                    } else {
                        (new, old)
                    }
                }
                // Nothing but noise, past what a search is patient for.
                4 => {
                    let kinds = [2, 5, 30, 100][self.below(4)];
                    (self.lines(3000, kinds), self.lines(2800, kinds))
                }
                // Noise around lines both sides keep, where a split is good.
                _ => {
                    let shared = self.lines(3000, 100_000);
                    let mut sides = [Vec::new(), Vec::new()];
                    for run in shared.chunks(150) {
                        for side in &mut sides {
                            let noise = 40 + self.below(120);
                            side.extend(self.lines(noise, 6).iter().map(|line| line + 200_000));
                            side.extend_from_slice(run);
                        }
                    }
                    let [old, new] = sides;
                    (old, new)
                }
            }
        }
    }

    /// What a search of two ranges finds, and the turns it gave its host.
    fn found(
        old: &[u32],
        old_lines: Range<usize>,
        new: &[u32],
        new_lines: Range<usize>,
    ) -> (Vec<DiffOp>, usize) {
        let numbers = old.iter().chain(new).max().map_or(0, |line| line + 1);
        let mut search = Search::new(numbers as usize);
        let mut pace = Pace::default();
        let mut changes = pin!(search.changes(old, old_lines, new, new_lines, &mut pace));
        let mut turns = 0;
        loop {
            if let Poll::Ready(ops) = changes
                .as_mut()
                .poll(&mut Context::from_waker(Waker::noop()))
            {
                return (ops, turns);
            }
            turns += 1;
        }
    }

    fn assert_as_similar(old: &[u32], new: &[u32], what: &str) {
        let (olds, news) = (0..old.len(), 0..new.len());
        let expected = capture_diff(Algorithm::Myers, old, olds.clone(), new, news.clone());
        assert!(found(old, olds, new, news).0 == expected, "{what}");
    }

    #[test]
    fn finds_what_similar_finds() {
        for (shape, cases) in [(0, 1500), (1, 60), (2, 60), (3, 40), (4, 8), (5, 6)] {
            for case in 0..cases {
                let mut random = Random(shape as u64 * 10_000 + case);
                let (old, new) = random.pair(shape);
                assert_as_similar(&old, &new, &format!("shape {shape}, case {case}"));
            }
        }
    }

    #[test]
    fn finds_what_similar_finds_between_two_pins() {
        for case in 0..60 {
            let mut random = Random(case);
            let (old, new) = random.pair(1);
            let old_lines = random.below(old.len() / 2)..old.len() - random.below(old.len() / 2);
            let new_lines = random.below(new.len() / 2)..new.len() - random.below(new.len() / 2);
            let expected = capture_diff(
                Algorithm::Myers,
                &old[..],
                old_lines.clone(),
                &new[..],
                new_lines.clone(),
            );
            assert!(
                found(&old, old_lines, &new, new_lines).0 == expected,
                "case {case}"
            );
        }
    }

    #[test]
    fn a_long_search_gives_its_host_a_turn_every_slice() {
        let mut random = Random(3);
        let (old, new) = (random.lines(6000, 50), random.lines(6000, 50));
        let (_, turns) = found(&old, 0..old.len(), &new, 0..new.len());
        assert!(turns > 50, "{turns}");
        let (_, turns) = found(&old, 0..100, &old, 0..100);
        assert_eq!(turns, 0);
    }
}
