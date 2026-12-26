//! Where GNU patch 2.8 places a section's hunks in a file, and what it
//! reports and rejects doing it. Lines compare with the newline each ends
//! with, so a last line without one matches only a hunk line a `\` line
//! marks so.

use std::ops::{Range, RangeInclusive};

use super::parse::{CUT, Hunk, Line};
use crate::constants::WORK;
use crate::task::pause;

/// How hunks are placed: `-F`, `-l`, and what `-f` and `-t` do about a
/// patch that reads the other way round; `--verbose` reports every hunk.
#[derive(Clone, Copy)]
pub(super) struct Placing {
    pub(super) fuzz: i64,
    pub(super) loose: bool,
    pub(super) force: bool,
    pub(super) batch: bool,
    pub(super) verbose: bool,
}

// A frozen clock can take 4096 drains of four polls each to yield.
// Limit each poll to 4 KiB of exact comparisons (64 MiB per turn),
// 256 short probes or 409 loose bytes.
const MATCH_WORK: usize = WORK / 4;
const PROBE_WORK: usize = 16;
const LOOSE_BYTE_WORK: usize = 10;

/// Work left in this poll, shared by every search in the command.
pub(super) struct MatchBudget(usize);

impl Default for MatchBudget {
    fn default() -> Self {
        Self(MATCH_WORK)
    }
}

impl MatchBudget {
    fn needs_pause(&mut self, work: usize) -> bool {
        let pause = work > self.0;
        if pause {
            self.0 = MATCH_WORK;
        }
        self.0 -= work;
        pause
    }

    async fn charge(&mut self, work: usize) {
        if self.needs_pause(work) {
            pause().await;
        }
    }

    async fn refill(&mut self) {
        pause().await;
        self.0 = MATCH_WORK;
    }
}

fn blank(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\n' | b'\r')
}

async fn after_blanks<'a>(mut line: &'a [u8], work: &mut MatchBudget) -> &'a [u8] {
    while !line.is_empty() {
        if work.0 < LOOSE_BYTE_WORK {
            work.refill().await;
        }
        let width = line.len().min(work.0 / LOOSE_BYTE_WORK);
        if let Some(end) = line[..width].iter().position(|&byte| !blank(byte)) {
            work.0 -= (end + 1) * LOOSE_BYTE_WORK;
            return &line[end..];
        }
        work.0 -= width * LOOSE_BYTE_WORK;
        line = &line[width..];
    }
    line
}

/// With `-l`, paired blank runs match and trailing blanks are ignored.
/// If an equal prefix ends in a blank, resume by consuming the rest of
/// that run on both sides, even when only one side still has blanks.
pub(super) async fn loosely_same(
    mut left: &[u8],
    mut right: &[u8],
    work: &mut MatchBudget,
) -> bool {
    loop {
        if left.is_empty() {
            return after_blanks(right, work).await.is_empty();
        }
        if right.is_empty() {
            return after_blanks(left, work).await.is_empty();
        }
        if blank(left[0]) && blank(right[0]) {
            left = after_blanks(left, work).await;
            right = after_blanks(right, work).await;
            continue;
        }
        if left[0] != right[0] {
            return false;
        }
        if work.0 < LOOSE_BYTE_WORK {
            work.refill().await;
        }
        let width = left.len().min(right.len()).min(work.0 / LOOSE_BYTE_WORK);
        let (a, b) = (&left[..width], &right[..width]);
        // After a blank run the remaining suffix may match byte for byte.
        if width == left.len() && width == right.len() && a == b {
            work.0 -= width;
            return true;
        }
        let same = a.iter().zip(b).position(|(a, b)| a != b).unwrap_or(width);
        work.0 -= same * LOOSE_BYTE_WORK;
        left = &left[same..];
        right = &right[same..];
        if blank(a[same - 1]) {
            left = after_blanks(left, work).await;
            right = after_blanks(right, work).await;
        }
    }
}

/// What a hunk looks for in the file: its old side (context and removed
/// lines), the context lines before its first change and after its last,
/// and the line its header says the old side starts at. An empty old side
/// (`-3,0`) goes in after the line it names, so it claims the line after
/// that.
struct Needle<'a> {
    old: Vec<&'a [u8]>,
    lead: usize,
    trail: usize,
    claimed: i64,
    /// `-l`: blanks are matched loosely.
    loose: bool,
}

fn needle<'a>(hunk: &Hunk<'a>, loose: bool) -> Needle<'a> {
    let context = |line: &&Line<'_>| line.kind == b' ';
    let lead = hunk.body.iter().take_while(context).count();
    let trail = hunk.body[lead..].iter().rev().take_while(context).count();
    let old: Vec<&[u8]> = hunk
        .body
        .iter()
        .filter(|line| line.kind != b'+')
        .map(|line| line.text)
        .collect();
    let claimed = hunk.old_start + i64::from(old.is_empty());
    Needle {
        old,
        lead,
        trail,
        claimed,
        loose,
    }
}

/// The context lines still compared above and below at `fuzz`. Fuzz is
/// spent on the longer end first: a hunk with three lines of context above
/// its change and one below compares (3, 1) at fuzz 0, (2, 1) at fuzz 1
/// and (1, 1) at fuzz 2.
fn compared_at(needle: &Needle<'_>, fuzz: i64) -> (usize, usize) {
    let most = needle.lead.max(needle.trail) as i64 - fuzz;
    let keep = |side: usize| (side as i64).min(most).max(0) as usize;
    (keep(needle.lead), keep(needle.trail))
}

/// The indexes of the hunk's old side it still reads with `compared`.
fn kept(needle: &Needle<'_>, compared: (usize, usize)) -> Range<usize> {
    let (above, below) = compared;
    needle.lead - above..needle.old.len() - needle.trail + below
}

/// The first and last 0-based lines a hunk reading `kept` of its old side
/// can start at: the lines it reads must be in the file, and only what it
/// leaves out may hang off either end. One that reads no line is held by
/// the end alone (`first` is `i64::MIN`): it sits at any line up to
/// `last`, however far above the file, so a search for it ends at its
/// first try.
fn starts(lines: &[&[u8]], kept: &Range<usize>) -> (i64, i64) {
    let first = if kept.is_empty() {
        i64::MIN
    } else {
        -(kept.start as i64)
    };
    (first, lines.len() as i64 - kept.end as i64)
}

/// Whether the hunk's old side, starting at 0-based line `at`, is there,
/// reading only the context `compared` keeps. Lines left out above may
/// hang off the top of the file, but nothing may run past its end except
/// what is left out below. A hunk with less context at one end than at
/// the other was cut short by that end of the file, so while that still
/// holds it must meet it: a short bottom ends on the file's last line, and
/// a short top whose header names line 1 starts on the first. Such a hunk
/// is not found at all, rather than found out of order, where it would
/// reach back into what earlier hunks used up: one meeting the end must
/// start at or after `used`, and one meeting the start must make its first
/// change at or after it.
async fn sits(
    lines: &[&[u8]],
    needle: &Needle<'_>,
    at: i64,
    compared: (usize, usize),
    used: i64,
    work: &mut MatchBudget,
) -> bool {
    if work.needs_pause(PROBE_WORK) {
        pause().await;
    }
    let (above, below) = compared;
    let kept = kept(needle, compared);
    let (first, last) = starts(lines, &kept);
    if !(first..=last).contains(&at) {
        return false;
    }
    let len = lines.len() as i64;
    if above > below && (at + needle.old.len() as i64 != len || at < used) {
        return false;
    }
    if above < below && needle.claimed <= 1 && (at != 0 || (needle.lead as i64) < used) {
        return false;
    }
    let mut index = kept.start;
    while index < kept.end {
        // Consume the equal prefix with a local counter. Keep the common
        // short-line loop free of suspension points and save its position
        // before a refill or a comparison that can itself pause.
        let mut remaining = work.0;
        while index < kept.end {
            let old = needle.old[index];
            let cost = old.len().max(PROBE_WORK);
            if cost > remaining || lines[(at + index as i64) as usize] != old {
                break;
            }
            remaining -= cost;
            index += 1;
        }
        work.0 = remaining;
        if index == kept.end {
            break;
        }
        let (line, old) = (lines[(at + index as i64) as usize], needle.old[index]);
        let cost = if line.len() == old.len() {
            old.len().max(PROBE_WORK)
        } else {
            PROBE_WORK
        };
        if cost <= MATCH_WORK {
            if cost > remaining {
                work.refill().await;
                continue;
            }
            work.0 -= cost;
            if !needle.loose {
                return false;
            }
        }
        if needle.loose {
            if !loosely_same(line, old, work).await {
                return false;
            }
        } else {
            for (a, b) in line.chunks(MATCH_WORK).zip(old.chunks(MATCH_WORK)) {
                work.charge(a.len()).await;
                if a != b {
                    return false;
                }
            }
        }
        index += 1;
    }
    true
}

/// Candidate lines in the order GNU patch 2.8 tries a hunk.
/// From an expected line at or past `used` (the lines the hunks placed
/// before it used up) the search fans out: the expected line, one line
/// later, one earlier, two later and so on, so at equal distance the later
/// line wins, and it goes no higher than `used`. From an expected line
/// above `used` it reaches as far above the expected line as `used` is
/// below it, and tries that farthest line first, then `used`, then the
/// lines between them in file order, then the lines after `used`: with 20
/// lines used and a hunk expected at line 15 it tries 9, 21, 10, 11, ...,
/// 20, 22, ... (1-based). There, a hunk expected past the last line it
/// fits at (`last`) is not tried anywhere. The search visits only the
/// lines from `first` to `last`, those the hunk can start at (`starts`).
pub(super) fn candidates(
    expected: i64,
    used: i64,
    first: i64,
    last: i64,
) -> impl Iterator<Item = i64> {
    let mut behind = (expected < used && expected <= last).then(|| {
        let farthest = expected.saturating_mul(2).saturating_sub(used);
        [farthest, used]
            .into_iter()
            .filter(move |at| (first..=last).contains(at))
            .chain((farthest + 1).max(first)..used.min(last + 1))
            .chain(used.saturating_add(1).max(first)..=last)
    });
    let low = used.max(first);
    let pivot = expected.min(last).max(low);
    let mut later = pivot..=last;
    let mut center = later.next();
    let mut earlier = (low..pivot).rev();
    let mut take_earlier = false;
    std::iter::from_fn(move || {
        if expected < used {
            return behind.as_mut()?.next();
        }
        if let Some(at) = center.take() {
            return Some(at);
        }
        let earlier_first = take_earlier;
        take_earlier = !take_earlier;
        if earlier_first {
            earlier.next().or_else(|| later.next())
        } else {
            later.next().or_else(|| earlier.next())
        }
    })
}

/// Whether `candidates` ever tries line `at`.
pub(super) fn is_tried(at: i64, expected: i64, used: i64, first: i64, last: i64) -> bool {
    if !(first..=last).contains(&at) {
        return false;
    }
    if expected < used {
        let farthest = expected.saturating_mul(2).saturating_sub(used);
        return expected <= last
            && (at == farthest
                || at == used
                || (farthest < at && at < used.min(last + 1))
                || (used < at && at <= last));
    }
    at >= used
}

/// The 0-based line the hunk is found at with `fuzz`, or None. A hunk with
/// no old side is not looked for: it goes where it is expected. One held
/// to an end of the file (see `sits`) is tried at that one line, if the
/// search would reach it, instead of at every line the search tries. One
/// that lands on the line before the first, line 0, is taken as not found
/// at all, though one landing higher still is found there (GNU: `-0,0`
/// expected one line up fails plainly, expected two lines up it fails as
/// misordered).
async fn seek(
    lines: &[&[u8]],
    needle: &Needle<'_>,
    fuzz: i64,
    expected: i64,
    used: i64,
    work: &mut MatchBudget,
) -> Option<i64> {
    let mut found = Some(expected);
    if !needle.old.is_empty() {
        let compared = compared_at(needle, fuzz);
        let (above, below) = compared;
        let (first, last) = starts(lines, &kept(needle, compared));
        let edge = if above > below {
            Some(lines.len() as i64 - needle.old.len() as i64)
        } else if above < below && needle.claimed <= 1 {
            Some(0)
        } else {
            None
        };
        found = None;
        if let Some(at) = edge {
            if is_tried(at, expected, used, first, last)
                && sits(lines, needle, at, compared, used, work).await
            {
                found = Some(at);
            }
        } else {
            for at in candidates(expected, used, first, last) {
                if sits(lines, needle, at, compared, used, work).await {
                    found = Some(at);
                    break;
                }
            }
        }
    }
    found.filter(|&at| at != -1)
}

/// The fuzz levels worth trying, each one comparing less than the last.
fn fuzz_steps(needle: &Needle<'_>, most: i64) -> RangeInclusive<i64> {
    0..=most.min(needle.lead.max(needle.trail) as i64)
}

/// Write the hunk's changes, placed at 0-based line `at`, onto `out`, and
/// return the line after the last one it changed. Only the part from its
/// first change to its last is written: the context around it stays in
/// the file, where a later hunk may still read it, and context between
/// changes is copied from the file rather than from the patch.
fn emit<'a>(
    lines: &[&'a [u8]],
    hunk: &Hunk<'a>,
    needle: &Needle<'_>,
    at: i64,
    out: &mut Vec<&'a [u8]>,
) -> i64 {
    let mut source = at + needle.lead as i64;
    for line in &hunk.body[needle.lead..hunk.body.len() - needle.trail] {
        match line.kind {
            b'+' => {
                out.push(line.text);
                continue;
            }
            b' ' => out.push(lines[source as usize]),
            _ => {}
        }
        source += 1;
    }
    source
}

fn placed_note(ordinal: usize, line: i64, fuzz: i64, moved: i64) -> String {
    let mut text = format!("Hunk #{ordinal} succeeded at {line}");
    if fuzz != 0 {
        text += &format!(" with fuzz {fuzz}");
    }
    if moved != 0 {
        let plural = if moved == 1 { "" } else { "s" };
        text += &format!(" (offset {moved} line{plural})");
    }
    text + "."
}

/// GNU's question about a patch that reads the wrong way round, as a run
/// without a terminal answers it, with its default: what ends the line
/// saying why, then the lines after it.
pub(super) fn question(reverse: bool, forward: bool) -> (&'static str, &'static [&'static str]) {
    let after: &[&str] = &["Apply anyway? [n] ", "Skipping patch."];
    match (forward, reverse) {
        (true, _) => ("  Skipping patch.", &[]),
        (false, true) => ("  Ignore -R? [n] ", after),
        (false, false) => ("  Assume -R? [n] ", after),
    }
}

/// What `-t` says of a patch that reads as the other direction.
fn batch_note(reverse: bool) -> String {
    if reverse {
        "Unreversed patch detected!  Ignoring -R.".to_owned()
    } else {
        "Reversed (or previously applied) patch detected!  Assuming -R.".to_owned()
    }
}

/// GNU's lines for a patch that reads as the other direction.
fn reversed_notes(reverse: bool, forward: bool) -> Vec<String> {
    let seen = if reverse {
        "Unreversed patch detected!"
    } else {
        "Reversed (or previously applied) patch detected!"
    };
    let (ask, after) = question(reverse, forward);
    let after = after.iter().map(|line| (*line).to_owned());
    std::iter::once(format!("{seen}{ask}"))
        .chain(after)
        .collect()
}

/// The section's hunks as they are tried (`-R` swaps them), for a reject
/// file, each with no lines added before it.
pub(super) fn as_tried<'a>(hunks: &[Hunk<'a>], reverse: bool) -> Vec<(Hunk<'a>, i64)> {
    hunks.iter().map(|hunk| (hunk.tried(reverse), 0)).collect()
}

/// What applying one section did: the patched lines (None when skipped),
/// the lines GNU prints after `patching file`, the hunks for the reject
/// file as tried, each with the lines the hunks placed before it added,
/// and whether every hunk applied where it said with no fuzz.
pub(super) struct Outcome<'a> {
    pub(super) lines: Option<Vec<&'a [u8]>>,
    pub(super) notes: Vec<String>,
    pub(super) rejected: Vec<(Hunk<'a>, i64)>,
    pub(super) exact: bool,
}

/// Apply one section's hunks to a file's lines, as GNU patch does. Each
/// hunk is looked for where its header and the hunks before it point, at
/// fuzz 0 and then with more of its outer context left out; one found
/// nowhere is rejected. A hunk found where its change would land on lines
/// an earlier hunk already changed is rejected too, and no further fuzz is
/// tried for it. When the first hunk is not found but reads at that same
/// fuzz the other way round, the file is skipped as already applied (or
/// reversed). Lines are reported in the patched file's numbering; a failed
/// hunk whose first line and the file's end differently, one in CRLF and
/// the other not, says `(different line endings)`, and a hunk the patch
/// ended inside is preceded by GNU's line saying so. A line reported past
/// the largest `i64` wraps around, as the reference prints it. Where a
/// placement would pass `i64`'s bounds instead, it stops at them: the line
/// each misordered hunk reaches is twice as far as the last one's, and
/// the reference, overflowing there, searches on without end.
pub(super) async fn section<'a>(
    lines: &[&'a [u8]],
    hunks: &[Hunk<'a>],
    reverse: bool,
    forward: bool,
    placing: Placing,
    work: &mut MatchBudget,
) -> Outcome<'a> {
    let mut out = Vec::with_capacity(lines.len());
    let mut notes = Vec::new();
    let mut rejected = Vec::new();
    let mut exact = true;
    let (mut used, mut shift, mut grown) = (0i64, 0i64, 0i64);
    let crlf = |line: Option<&[u8]>| line.is_some_and(|line| line.ends_with(b"\r\n"));
    for (index, given) in hunks.iter().enumerate() {
        work.charge(PROBE_WORK).await;
        let ordinal = index + 1;
        if given.cut {
            notes.push(CUT.to_owned());
        }
        let hunk = given.tried(reverse);
        let want = needle(&hunk, placing.loose);
        let swapped = (ordinal == 1 && !placing.force).then(|| hunk.swapped());
        let other = swapped.as_ref().map(|hunk| needle(hunk, placing.loose));
        let expected = (want.claimed - 1).saturating_add(shift);
        let mut placed = None;
        for fuzz in fuzz_steps(&want, placing.fuzz) {
            work.charge(PROBE_WORK).await;
            if let Some(at) = seek(lines, &want, fuzz, expected, used, work).await {
                placed = Some((at, fuzz));
                break;
            }
            if let Some(other) = &other {
                if seek(lines, other, fuzz, other.claimed - 1, 0, work)
                    .await
                    .is_some()
                {
                    if placing.batch && !forward {
                        let again = Placing {
                            force: true,
                            batch: false,
                            ..placing
                        };
                        let mut outcome =
                            Box::pin(section(lines, hunks, !reverse, forward, again, work)).await;
                        outcome.notes.insert(0, batch_note(reverse));
                        return outcome;
                    }
                    notes.extend(reversed_notes(reverse, forward));
                    return Outcome {
                        lines: None,
                        notes,
                        rejected: as_tried(hunks, reverse),
                        exact: false,
                    };
                }
            }
        }
        let Some((at, fuzz)) = placed.filter(|&(at, _)| at + want.lead as i64 >= used) else {
            let line = match placed {
                Some((at, _)) => {
                    notes.push("misordered hunks! output would be garbled".to_owned());
                    shift = (at + 1).saturating_sub(want.claimed);
                    at + 1
                }
                None => want.claimed,
            };
            let endings =
                crlf(lines.first().copied()) != crlf(hunk.body.first().map(|line| line.text));
            let endings = if endings {
                " (different line endings)"
            } else {
                ""
            };
            notes.push(format!(
                "Hunk #{ordinal} FAILED at {}{endings}.",
                line.wrapping_add(grown)
            ));
            rejected.push((hunk, grown));
            exact = false;
            continue;
        };
        let line = at.saturating_add(1);
        shift = line - want.claimed;
        if fuzz != 0 || shift != 0 {
            notes.push(placed_note(ordinal, line.wrapping_add(grown), fuzz, shift));
            exact = false;
        } else if placing.verbose {
            let line = line.wrapping_add(grown);
            notes.push(format!("Hunk #{ordinal} succeeded at {line}."));
        }
        out.extend_from_slice(window(lines, used, at + want.lead as i64));
        used = emit(lines, &hunk, &want, at, &mut out);
        let (old, new) = hunk.sizes();
        grown += new - old;
    }
    out.extend_from_slice(window(lines, used, lines.len() as i64));
    Outcome {
        lines: Some(out),
        notes,
        rejected,
        exact,
    }
}

/// The file's lines from `from` to `to`, as far as the file goes: a hunk
/// with no old side goes where it is expected, past the end or not, and
/// however far past it (the reference walks every line up to it, so one
/// near the largest line number never finishes there).
fn window<'s, 'a>(lines: &'s [&'a [u8]], from: i64, to: i64) -> &'s [&'a [u8]] {
    let clamp = |at: i64| usize::try_from(at.max(0)).map_or(lines.len(), |at| at.min(lines.len()));
    &lines[clamp(from)..clamp(to).max(clamp(from))]
}

/// The patched file's text: a line the file or the patch left without a
/// newline gains one when another line follows it, as GNU writes it.
pub(super) fn text(lines: &[&[u8]]) -> Vec<u8> {
    let mut out = Vec::with_capacity(lines.iter().map(|line| line.len() + 1).sum());
    for (index, line) in lines.iter().enumerate() {
        out.extend_from_slice(line);
        if index + 1 < lines.len() && !line.ends_with(b"\n") {
            out.push(b'\n');
        }
    }
    out
}

fn span(start: i64, count: i64) -> String {
    if count == 1 {
        start.to_string()
    } else {
        format!("{start},{count}")
    }
}

/// A hunk as GNU writes it back to a reject file: the `@@` line moved by
/// `grown` (the lines the hunks placed before it added, wrapping past the
/// largest `i64` as `section` reports a line), and each run of
/// changes listing its removed lines before its added ones, every line as
/// the patch ended it.
pub(super) fn reject(hunk: &Hunk<'_>, grown: i64, out: &mut Vec<u8>) {
    let (old, new) = hunk.sizes();
    let old = span(hunk.old_start.wrapping_add(grown), old);
    let new = span(hunk.new_start.wrapping_add(grown), new);
    out.extend_from_slice(format!("@@ -{old} +{new} @@").as_bytes());
    out.extend_from_slice(hunk.note);
    out.push(b'\n');
    let mut added: Vec<&Line<'_>> = Vec::new();
    let put = |line: &Line<'_>, out: &mut Vec<u8>| {
        out.push(line.kind);
        out.extend_from_slice(line.text);
    };
    for line in &hunk.body {
        if line.kind == b'+' {
            added.push(line);
            continue;
        }
        if line.kind == b' ' {
            for line in added.drain(..) {
                put(line, out);
            }
        }
        put(line, out);
    }
    for line in added {
        put(line, out);
    }
}
