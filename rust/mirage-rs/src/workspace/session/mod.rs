//! A session's shell variables: one record per name, holding its value and
//! the attributes set on it, the scopes a function call and a prefix
//! assignment open over the records, and `$RANDOM`'s generator. A value is a
//! scalar, an indexed array or an associative one, or none at all for a name
//! declared but unset, which is not the empty string: `${D-d}` reads `d` for
//! `declare D` and nothing for `D=`. Text is bytes, as the shell's is.
//!
//! The store is the one place a record changes (`place`), so the bytes the
//! records hold, which `max_env` caps, are counted as they change. A write
//! the line asks for lands through the writer (`workspace/executor/write.rs`), which
//! refuses a hidden or readonly name first; the steps here are its parts.
//!
//! Forks share what they hold: the table and each record are counted
//! references, so a subshell or a command substitution copies nothing until
//! it writes, and its first write copies the table's pointers, not the
//! values.

mod random;
mod reading;
mod scope;
pub mod task;
mod value;

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use crate::policy::{VarScope, Visibility, VisibilityMatcher};
use crate::workspace::expand::arith::{self, Halt, Outcome, Vars};

pub use random::Draws;
use random::draw;
use value::saves_alike;
pub use value::{
    Assoc, EXPORT, INTEGER, Indexed, Kind, LOWER, Managed, NAMEREF, READONLY, Slot, TRACE,
    UNASSIGNED, UPPER, Value, Var, attrs_of, entry_bytes, letters,
};

pub const RANDOM: &str = "RANDOM";
/// The running command's line and the process running it, which the
/// shell computes at each read until `unset` makes them ordinary names.
pub const LINENO: &str = "LINENO";
pub const BASHPID: &str = "BASHPID";
/// The clock's names: seconds since the shell started, or since a value
/// was assigned to it, and the time now in whole seconds and to the
/// microsecond. `SRANDOM` draws 32 random bits at each read. Each ends its
/// special meaning at `unset`, as `LINENO` does.
pub const SECONDS: &str = "SECONDS";
pub const EPOCHSECONDS: &str = "EPOCHSECONDS";
pub const EPOCHREALTIME: &str = "EPOCHREALTIME";
pub const SRANDOM: &str = "SRANDOM";
pub const BASH_LINENO: &str = "BASH_LINENO";
pub const BASH_SOURCE: &str = "BASH_SOURCE";
pub const PIPESTATUS: &str = "PIPESTATUS";

/// Microseconds in a second, the clock's unit.
const MICROS: i64 = 1_000_000;

/// A mark a read sets through a shared reference, copied by a fork.
#[derive(Default)]
struct Flag(std::sync::atomic::AtomicBool);

impl Clone for Flag {
    fn clone(&self) -> Self {
        Self(std::sync::atomic::AtomicBool::new(
            self.0.load(Ordering::Relaxed),
        ))
    }
}

/// The names whose special meaning `unset` and an unadorned `local` end:
/// the running command's line and process, the clock's and `SRANDOM`.
pub fn ends_at_unset(name: &str) -> bool {
    matches!(
        name,
        LINENO | BASHPID | SECONDS | EPOCHSECONDS | EPOCHREALTIME | SRANDOM
    )
}

/// The seed word `$RANDOM`'s generator last consumed. `Fresh` has none and
/// draws its first seed from the host; `Off` is after `unset RANDOM`, or
/// an array landing on it, which end its special meaning for good.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Seed {
    Fresh,
    Off,
    Word(Vec<u8>),
}

/// What a write assigns of an array: the indexes or keys, so an `-i`
/// array never evaluates its other elements again.
#[derive(Clone, Debug)]
pub enum Assigned {
    Indexes(HashSet<i64>),
    Keys(HashSet<Vec<u8>>),
}

/// The stamps the stores' records take, each used once across every store.
static STAMPS: AtomicU64 = AtomicU64::new(1);

/// A stamp no store has taken.
fn fresh_stamp() -> u64 {
    STAMPS.fetch_add(1, Ordering::Relaxed)
}

/// Where a host draws a generator's first seed: the workspace's id source.
pub type Ids = Arc<dyn Fn() -> u32 + Send + Sync>;

/// The scope a function call or a prefix assignment opens: the records it
/// shadowed, None for a name that had none. `temp` marks a prefix
/// assignment's scope, bash's temporary environment of `x=1 f`.
#[derive(Clone, Debug, Default)]
struct Frame {
    pub(super) saved: HashMap<String, Option<Arc<Var>>>,
    pub(super) temp: bool,
    /// The count `SECONDS` held before a prefix assignment restarted it,
    /// which closing the scope puts back; None when the scope saved none.
    pub(super) seconds: Option<Option<(i64, i64)>>,
}

/// What a write replaced: a record, or an array's element with the
/// attributes and the pointer its record had.
#[derive(Clone)]
enum Replaced {
    Record(String, Option<Arc<Var>>),
    Element(String, Slot, Option<Vec<u8>>, u8, Option<Box<Managed>>),
}

/// `$RANDOM`'s state, its last value, its seed and its record.
pub type Generator = (Option<u32>, u32, Seed, Option<Arc<Var>>);

/// A session's variables.
#[derive(Clone)]
pub struct Store {
    vars: Arc<HashMap<Arc<str>, Arc<Var>>>,
    /// What each write since `attempt` replaced, None outside one.
    replaced: Option<Vec<Replaced>>,
    frames: Vec<Frame>,
    /// The running function's frame, None outside every function.
    local: Option<usize>,
    /// The names a running `declare -g` put at global scope: each with
    /// the outermost frame that shadows it and the local it set aside.
    reached: Vec<(String, usize, Option<Arc<Var>>)>,
    /// The caller's seed for every frame shadowing `RANDOM`, innermost last.
    local_random: Vec<Seed>,
    random_state: Option<u32>,
    random_seed: Seed,
    random_last: u32,
    /// The first seed the host gave, which a draw undone starts from again.
    first_seed: Option<u32>,
    hidden: Option<Arc<VisibilityMatcher>>,
    ids: Ids,
    held: usize,
    /// A fresh stamp on every change to the records or the hidden names.
    stamp: u64,
    /// The dotglob change from the last assignment to GLOBIGNORE, until the host applies it.
    pending_dotglob: Option<bool>,
    /// A write landed on PATH since the host last asked, which empties
    /// the shell's table of where it found each command (`hash`).
    path_written: bool,
    /// `${PIPESTATUS[@]}`: each stage's status in the last pipeline.
    pipe_status: Vec<i32>,
    /// `${FUNCNAME[@]}`: the running functions, innermost first; None
    /// once `unset FUNCNAME` made it an ordinary name.
    function_names: Option<Vec<Vec<u8>>>,
    /// The file defining each active function or sourced script, innermost first.
    pub(crate) source_files: Vec<Vec<u8>>,
    /// `${BASH_LINENO[@]}`: the line each running function and sourced
    /// file was called from, innermost first.
    call_lines: Vec<usize>,
    /// `$LINENO`, the running command's line, and `$BASHPID`, the process
    /// running it.
    line: usize,
    bash_pid: u32,
    /// The time now and when the running shell started, in epoch
    /// microseconds, 0 from a host that keeps no clock; and the value last
    /// assigned to `SECONDS`, with when, which holds across the shells a
    /// session runs, as the value of any variable it assigned does.
    now_us: i64,
    started_us: i64,
    seconds: Option<(i64, i64)>,
    /// Whether `$SECONDS` was read: bash makes it an integer then, so a
    /// later `SECONDS+=n` adds rather than appends.
    seconds_read: Flag,
    /// Whether what a call's frame or its shell sets was read (`frame_read`).
    frame_read: Flag,
    /// `LINENO` and `BASHPID` once unset: ordinary names from then on.
    plain: Vec<String>,
    /// Whether `LINENO` or `BASHPID` was plain where a frame made it
    /// local, one entry per local, innermost last.
    local_plain: Vec<(String, bool)>,
    /// How the shell leads a diagnostic of its own (`bash: line 3: `).
    voice: Arc<[u8]>,
    /// The home a bare `~` names while `HOME` is unset, and each user's
    /// for `~name`: the session's user database.
    home: Arc<[u8]>,
    homes: Arc<[(Vec<u8>, Vec<u8>)]>,
}

impl std::fmt::Debug for Store {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Store")
            .field("vars", &self.vars)
            .field("held", &self.held)
            .finish_non_exhaustive()
    }
}

impl Store {
    pub fn new(ids: Ids) -> Self {
        Self {
            vars: Arc::default(),
            replaced: None,
            frames: Vec::new(),
            local: None,
            reached: Vec::new(),
            local_random: Vec::new(),
            random_state: None,
            random_seed: Seed::Fresh,
            random_last: 0,
            first_seed: None,
            hidden: None,
            ids,
            held: 0,
            stamp: fresh_stamp(),
            pending_dotglob: None,
            path_written: false,
            pipe_status: Vec::new(),
            function_names: Some(Vec::new()),
            source_files: Vec::new(),
            call_lines: Vec::new(),
            line: 0,
            bash_pid: 0,
            now_us: 0,
            started_us: 0,
            seconds: None,
            seconds_read: Flag::default(),
            frame_read: Flag::default(),
            plain: Vec::new(),
            local_plain: Vec::new(),
            voice: b"bash: "[..].into(),
            home: b"/"[..].into(),
            homes: Arc::default(),
        }
    }

    /// Set what the shell keeps of its own: each stage's status in the
    /// last pipeline, the running functions and the lines each frame was
    /// called from, innermost first, the running command's line, the
    /// process running it, and the voice its diagnostics lead with.
    pub fn set_specials(
        &mut self,
        pipe_status: Vec<i32>,
        function_names: Option<Vec<Vec<u8>>>,
        call_lines: Vec<usize>,
        line: usize,
        bash_pid: u32,
        voice: Vec<u8>,
    ) {
        self.pipe_status = pipe_status;
        self.function_names = function_names;
        self.call_lines = call_lines;
        self.line = line;
        self.bash_pid = bash_pid;
        self.voice = voice.into();
    }

    /// Set the clock `SECONDS`, `EPOCHSECONDS` and `EPOCHREALTIME` read:
    /// the time now and when the running shell started, in epoch
    /// microseconds; a `now_us` of 0 leaves the three unset.
    pub fn set_clock(&mut self, now_us: i64, started_us: i64) {
        let first = self.now_us == 0 && now_us != 0;
        self.now_us = now_us;
        self.started_us = started_us;
        if first && self.seconds.is_none() {
            self.import_seconds();
        }
    }

    /// Start the count from a `SECONDS` the shell's environment handed it
    /// (`export SECONDS=40; bash -c 'echo $SECONDS'` prints 40), as bash's
    /// startup assigns an imported one: the record landed before the shell
    /// had a clock, so no write restarted the count then.
    fn import_seconds(&mut self) {
        let text = match self.record(SECONDS).and_then(|var| var.value.as_ref()) {
            Some(Value::Scalar(text)) if self.counts_seconds(SECONDS) => text.clone(),
            _ => return,
        };
        let count = self.seconds_from(&text);
        self.seconds = Some((count, self.started_us));
    }

    /// Move the clock to `now_us` microseconds, the shell's start kept: a
    /// command substitution's answer brings the time it finished at, so a
    /// read later in the same word counts the time the child took.
    pub fn set_now(&mut self, now_us: i64) {
        if self.now_us != 0 && now_us != 0 {
            self.now_us = now_us;
        }
    }

    /// The line a statement run inside a loop stands on, `$LINENO`.
    pub fn set_line(&mut self, line: usize) {
        self.line = line;
    }

    /// A finished statement's status as `PIPESTATUS`.
    pub fn stamp_pipe_status(&mut self, status: i32) {
        self.pipe_status.clear();
        self.pipe_status.push(status);
    }

    /// A finished pipeline's statuses, a stage's each, as `PIPESTATUS`.
    pub fn stamp_pipe_statuses(&mut self, statuses: Vec<i32>) {
        self.pipe_status = statuses;
    }

    /// A scalar written to `PIPESTATUS` before any statement finished: it
    /// stays an ordinary variable, which no later statement updates.
    pub fn keep_pipe_status(&mut self) {
        if self.pipe_status.is_empty() && !self.plain.iter().any(|name| name == PIPESTATUS) {
            self.plain.push(PIPESTATUS.to_owned());
        }
    }

    /// How the shell leads a diagnostic of its own: the name of what it is
    /// reading and the running command's line (`bash: line 3: `).
    pub fn voice(&self) -> &[u8] {
        &self.voice
    }

    /// What a read of `$LINENO`, `$BASHPID`, one of the clock's names or
    /// `$SRANDOM` computes, through a reference: the running command's
    /// line, the process running it, the seconds since the shell started
    /// (or since `SECONDS` was assigned, plus the value), the time now, 32
    /// fresh random bits; None for any other name, a hidden one, or one
    /// unset or made local since, which reads as it was assigned.
    pub fn dynamic(&self, name: &str) -> Option<Vec<u8>> {
        self.compute(name, true)
    }

    /// What `dynamic` computes, for a listing: bash's bare `declare` and
    /// `set` show `SECONDS` without making it an integer, which a read
    /// does (`seconds_read`).
    pub fn peek(&self, name: &str) -> Option<Vec<u8>> {
        self.compute(name, false)
    }

    fn compute(&self, name: &str, read: bool) -> Option<Vec<u8>> {
        let name = self.target(name);
        if !self.is_dynamic(name) {
            return None;
        }
        let now = self.now_us;
        let text = match name {
            LINENO => {
                self.set_frame_read(true);
                self.line.to_string()
            }
            BASHPID => {
                self.set_frame_read(true);
                self.bash_pid.to_string()
            }
            SECONDS => {
                if read {
                    self.seconds_read.0.store(true, Ordering::Relaxed);
                }
                let (value, at) = self.seconds.unwrap_or((0, self.started_us));
                value
                    .saturating_add((now - at).div_euclid(MICROS))
                    .to_string()
            }
            EPOCHSECONDS => now.div_euclid(MICROS).to_string(),
            EPOCHREALTIME => format!("{}.{:06}", now.div_euclid(MICROS), now.rem_euclid(MICROS)),
            SRANDOM => (self.ids)().to_string(),
            _ => return None,
        };
        Some(text.into_bytes())
    }

    /// Whether a read of `name` computes its value now (`dynamic`), with
    /// nothing drawn: special, not hidden, not unset or made local, and a
    /// clock's name only while the host keeps a clock.
    pub fn is_dynamic(&self, name: &str) -> bool {
        let name = self.target(name);
        let clock = matches!(name, SECONDS | EPOCHSECONDS | EPOCHREALTIME);
        ends_at_unset(name)
            && !self.hidden(name)
            && !self.plain.iter().any(|held| held == name)
            && (!clock || self.now_us != 0)
    }

    /// Whether a write to `SECONDS` sets the count now.
    pub fn counts_seconds(&self, name: &str) -> bool {
        name == SECONDS && self.is_dynamic(name)
    }

    /// Restart the count at a `SECONDS=` write: `value` now, counting on.
    pub fn set_seconds(&mut self, value: i64) {
        self.seconds = Some((value, self.now_us));
    }

    /// Whether `SECONDS` was assigned, which makes it an integer in a
    /// listing.
    pub fn seconds_assigned(&self) -> bool {
        self.seconds.is_some()
    }

    /// Whether `$SECONDS` was read, after which bash takes it as an
    /// integer: `SECONDS+=5` adds then, and appends before.
    pub fn seconds_read(&self) -> bool {
        self.seconds_read.0.load(Ordering::Relaxed)
    }

    /// Put back whether `$SECONDS` was read, for an evaluation a caller
    /// declined and so never ran (`clean_arith`).
    pub fn set_seconds_read(&self, read: bool) {
        self.seconds_read.0.store(read, Ordering::Relaxed);
    }

    /// Whether `LINENO`, `FUNCNAME`, `BASH_LINENO`, `BASH_SOURCE` or
    /// `BASHPID` was read, by whatever name, since `set_frame_read` put it
    /// off.
    pub fn frame_read(&self) -> bool {
        self.frame_read.0.load(Ordering::Relaxed)
    }

    pub fn set_frame_read(&self, read: bool) {
        self.frame_read.0.store(read, Ordering::Relaxed);
    }

    /// Whether bash takes `SECONDS` as an integer: once it was read, or
    /// declared one, a value assigned to it is evaluated as arithmetic.
    pub fn seconds_integer(&self) -> bool {
        self.seconds_read() || self.record(SECONDS).is_some_and(|var| var.has(INTEGER))
    }

    /// End the special meaning of a name `unset` makes ordinary
    /// (`ends_at_unset`); no other name has one to end.
    fn make_plain(&mut self, name: &str) {
        if ends_at_unset(name) && !self.plain.iter().any(|plain| plain == name) {
            self.plain.push(name.to_owned());
        }
    }

    /// `PIPESTATUS`, `BASH_LINENO`, and `FUNCNAME` until `unset FUNCNAME`,
    /// from the shell's own bookkeeping, which a lookup and arithmetic answer, through a
    /// reference too, and an assignment never reaches; None for every other
    /// name, or a hidden one.
    pub fn special(&self, name: &str) -> Option<Indexed> {
        let name = self.target(name);
        if matches!(name, "FUNCNAME" | BASH_SOURCE | BASH_LINENO) {
            self.set_frame_read(true);
        }
        let array = match (name, &self.function_names) {
            ("PIPESTATUS", _) if !self.plain.iter().any(|held| held == name) => Indexed::dense(
                self.pipe_status
                    .iter()
                    .map(|status| status.to_string().into_bytes()),
            ),
            ("FUNCNAME", Some(names)) => Indexed::dense(names.iter().cloned()),
            (BASH_SOURCE, _) => Indexed::dense(self.source_files.iter().cloned()),
            (BASH_LINENO, _) => Indexed::dense(
                self.call_lines
                    .iter()
                    .map(|line| line.to_string().into_bytes()),
            ),
            _ => return None,
        };
        (!self.hidden(name)).then_some(array)
    }

    /// The names set now whose value the shell computes at each read, which
    /// `${!prefix@}` lists beside the stored ones: `PIPESTATUS` once a
    /// command has run, `FUNCNAME` inside a function, `BASH_LINENO` and
    /// `BASH_SOURCE` even empty, and `RANDOM`, `LINENO` and `BASHPID` until each is no longer
    /// special.
    pub fn computed(&self) -> impl Iterator<Item = &'static str> + '_ {
        [
            RANDOM,
            LINENO,
            BASHPID,
            SECONDS,
            EPOCHSECONDS,
            EPOCHREALTIME,
            SRANDOM,
            "PIPESTATUS",
            "FUNCNAME",
            BASH_LINENO,
            BASH_SOURCE,
        ]
        .into_iter()
        .filter(|&name| {
            self.random_special(name)
                || self.is_dynamic(name)
                || self.special(name).is_some_and(|array| {
                    !array.is_empty() || name == BASH_LINENO || name == BASH_SOURCE
                })
        })
    }

    /// Whether this store saves as `other` does, record for record. A
    /// fork that has written nothing shares the records outright, and a
    /// write undone (`TMP=x true`) puts back the record it replaced, so a
    /// host holding a fork of what it saved tells whether to save again
    /// without reading the records out.
    pub fn same_records(&self, other: &Store) -> bool {
        Arc::ptr_eq(&self.vars, &other.vars)
            || self.vars.len() == other.vars.len()
                && self.vars.iter().all(|(name, var)| {
                    other
                        .vars
                        .get(name)
                        .is_some_and(|theirs| Arc::ptr_eq(var, theirs) || saves_alike(var, theirs))
                })
    }

    /// Draw first seeds from `ids` from now on.
    pub fn set_ids(&mut self, ids: Ids) {
        self.ids = ids;
    }

    /// Read `~` and `~name` against the session's user database from now
    /// on: `home` while `HOME` is unset, and each user's own.
    pub fn set_homes(
        &mut self,
        home: Vec<u8>,
        homes: impl IntoIterator<Item = (Vec<u8>, Vec<u8>)>,
    ) {
        self.home = home.into();
        self.homes = homes.into_iter().collect();
    }

    /// The home a bare `~` names while `HOME` is unset.
    pub fn own_home(&self) -> &[u8] {
        &self.home
    }

    /// The home `~name` names, None for a user the database lacks.
    pub fn home_of(&self, name: &[u8]) -> Option<&[u8]> {
        self.homes
            .iter()
            .find(|(user, _)| user == name)
            .map(|(_, home)| home.as_slice())
    }

    /// Hide the names `matcher` hides: they read as unset and refuse
    /// writes.
    pub fn hide(&mut self, matcher: Option<Arc<VisibilityMatcher>>) {
        self.hidden = matcher;
        self.stamp = fresh_stamp();
    }

    /// Hide what `child`, a subshell of this store, hides, once a profile
    /// taken on while it ran had it hide other names; the stamp moves only
    /// then.
    pub fn hide_as(&mut self, child: &Store) {
        self.hide_if_new(child.hidden.clone());
    }

    /// Hide what `matcher` hides unless this store hides just that already,
    /// so the stamp moves only for a change.
    fn hide_if_new(&mut self, matcher: Option<Arc<VisibilityMatcher>>) {
        let same = match (&self.hidden, &matcher) {
            (Some(ours), Some(theirs)) => Arc::ptr_eq(ours, theirs),
            (ours, theirs) => ours.is_none() && theirs.is_none(),
        };
        if !same {
            self.hide(matcher);
        }
    }

    /// The `dotglob` setting the last write to GLOBIGNORE made, once: a
    /// non-empty value turns it on and `unset` turns it off.
    pub fn take_dotglob(&mut self) -> Option<bool> {
        self.pending_dotglob
            .take()
            .filter(|_| !self.hidden("GLOBIGNORE"))
    }

    /// Whether a value landed on PATH since the last ask, once: any
    /// assignment, the same value included, a temporary or local one and
    /// the record put back after it, and `unset`, as each empties bash's
    /// command table. Marking it (`export PATH`) lands no value.
    pub fn take_path_written(&mut self) -> bool {
        std::mem::take(&mut self.path_written)
    }

    /// Note a write landing on `name`, which on PATH empties the shell's
    /// command table.
    fn note_written(&mut self, name: &str) {
        if name == "PATH" {
            self.path_written = true;
        }
    }

    /// The stamp the records and the names hidden from them carry now: a
    /// fork keeps its source's until it changes, so a stamp names one view
    /// of the records, which a host keys what it derives from them by.
    pub fn stamp(&self) -> u64 {
        self.stamp
    }

    /// Hide the names a session's visibility lists, exactly or by glob.
    pub fn hide_vars(&mut self, names: &[String], patterns: &[String]) {
        let units = |list: &[String]| -> Vec<Vec<u32>> {
            list.iter()
                .map(|name| name.chars().map(u32::from).collect())
                .collect()
        };
        let hides = !names.is_empty() || !patterns.is_empty();
        self.hide(hides.then(|| {
            Arc::new(VisibilityMatcher::new(Visibility {
                vars: VarScope {
                    names: units(names),
                    patterns: units(patterns),
                },
                ..Visibility::default()
            }))
        }));
    }

    /// The bytes the variables hold: every record, names and values, and
    /// the records a running prefix assignment set aside, which bash keeps
    /// too.
    pub fn held(&self) -> usize {
        self.held + self.aside()
    }

    /// The bytes of what each prefix scope saved and of the values a
    /// `declare -g` reaching past one put aside, each unless the variables
    /// hold it again.
    fn aside(&self) -> usize {
        let temp = |index: usize| self.frames.get(index).is_some_and(|frame| frame.temp);
        let saved = self
            .frames
            .iter()
            .filter(|frame| frame.temp)
            .flat_map(|frame| frame.saved.iter());
        let reached = self
            .reached
            .iter()
            .filter(|(_, index, _)| temp(*index))
            .map(|(name, _, running)| (name, running));
        saved
            .chain(reached)
            .filter_map(|(name, var)| var.as_ref().map(|var| (name, var)))
            .filter(|(name, var)| {
                !self
                    .vars
                    .get(name.as_str())
                    .is_some_and(|held| Arc::ptr_eq(held, var))
            })
            .map(|(name, var)| entry_bytes(name, var.value.as_ref()))
            .sum()
    }

    pub fn hidden(&self, name: &str) -> bool {
        self.hidden.as_ref().is_some_and(|matcher| {
            let units: Vec<u32> = name.chars().map(u32::from).collect();
            matcher.var_hidden(&units)
        })
    }

    /// The raw record, hidden or not, references not followed.
    pub fn record(&self, name: &str) -> Option<&Var> {
        self.vars.get(name).map(Arc::as_ref)
    }

    /// The raw record shared rather than copied, which an undo puts back.
    pub fn share(&self, name: &str) -> Option<Arc<Var>> {
        self.vars.get(name).cloned()
    }

    /// Every record, in no order.
    pub fn records(&self) -> impl Iterator<Item = (&str, &Var)> {
        self.vars
            .iter()
            .map(|(name, var)| (name.as_ref(), var.as_ref()))
    }

    /// The one place a record changes: `var` replaces the name's record,
    /// or None drops it, and the one it replaced comes back. A table a fork
    /// still shares is copied first, pointers only.
    pub fn place(&mut self, name: &str, var: Option<Arc<Var>>) -> Option<Arc<Var>> {
        if var.is_none() && !self.vars.contains_key(name) {
            return None;
        }
        self.stamp = fresh_stamp();
        if name == "GLOBIGNORE" {
            match &var {
                None => self.pending_dotglob = Some(false),
                Some(var) if var.text().is_some_and(|v| !v.is_empty()) => {
                    self.pending_dotglob = Some(true)
                }
                _ => {}
            }
        }
        let vars = Arc::make_mut(&mut self.vars);
        let old = match var {
            Some(var) => {
                self.held += entry_bytes(name, var.value.as_ref());
                match vars.get_mut(name) {
                    Some(slot) => Some(std::mem::replace(slot, var)),
                    None => vars.insert(Arc::from(name), var),
                }
            }
            None => vars.remove(name),
        };
        if let Some(old) = &old {
            self.held -= entry_bytes(name, old.value.as_ref());
        }
        if let Some(replaced) = &mut self.replaced {
            replaced.push(Replaced::Record(name.to_owned(), old.clone()));
        }
        old
    }

    /// Start what may yet be undone: each write keeps what it replaced
    /// until `keep` or `undo`, which takes what this answers, the store as
    /// it stands but for its records.
    pub fn attempt(&mut self) -> Self {
        let vars = std::mem::take(&mut self.vars);
        let before = self.clone();
        self.vars = vars;
        self.replaced = Some(Vec::new());
        before
    }

    /// Keep what was written since `attempt`.
    pub fn keep(&mut self) {
        self.replaced = None;
    }

    /// Put the store back as `attempt` found it, but for what a profile
    /// taken on since hides, which stays hidden.
    pub fn undo(&mut self, before: Self) {
        let replaced = self.replaced.take().unwrap_or_default();
        let first_seed = self.first_seed;
        let hidden = self.hidden.clone();
        let mut records = std::mem::replace(self, before).vars;
        let vars = Arc::make_mut(&mut records);
        for replaced in replaced.into_iter().rev() {
            match replaced {
                Replaced::Record(name, Some(var)) => {
                    vars.insert(name.into(), var);
                }
                Replaced::Record(name, None) => {
                    vars.remove(name.as_str());
                }
                Replaced::Element(name, slot, text, attrs, managed) => {
                    if let Some(var) = vars.get_mut(name.as_str()).map(Arc::make_mut) {
                        var.value.as_mut().and_then(|value| value.put(&slot, text));
                        (var.attrs, var.managed) = (attrs, managed);
                    }
                }
            }
        }
        self.vars = records;
        self.first_seed = first_seed;
        self.hide_if_new(hidden);
    }

    /// The name a `declare -n` reference points at; None for one not yet
    /// aimed (`declare -n r` before `r=v`), which stands for nothing.
    pub fn nameref_target(&self, name: &str) -> Option<&str> {
        let var = self.record(name).filter(|var| var.has(NAMEREF))?;
        match var.text() {
            Some(target) if !target.is_empty() => std::str::from_utf8(target).ok(),
            _ => None,
        }
    }

    /// The variable a name stands for, following references. A chain that
    /// comes back to itself is bash's circular reference, read as unset:
    /// the empty name, which no record has.
    pub fn deref<'a>(&'a self, name: &'a str) -> &'a str {
        let mut current = name;
        let mut seen = HashSet::new();
        while let Some(target) = self.nameref_target(current) {
            if !seen.insert(current) {
                return "";
            }
            current = target;
        }
        current
    }

    /// The name a write lands on: its reference's target, or the
    /// reference's own record for a cycle.
    pub fn target<'a>(&'a self, name: &'a str) -> &'a str {
        let target = self.deref(name);
        if target.is_empty() { name } else { target }
    }

    /// The record a name stands for, references followed; None when
    /// unset or hidden.
    pub fn visible(&self, name: &str) -> Option<&Var> {
        let name = self.deref(name);
        if self.hidden(name) {
            return None;
        }
        self.record(name)
    }

    /// Whether characters are UTF-8 here, as setlocale reads it: the
    /// first of `LC_ALL`, `LC_CTYPE` and `LANG` that is set and not empty
    /// names a `language[_territory][.codeset][@modifier]` whose codeset,
    /// case and punctuation dropped, is `utf8`. Otherwise a character is a
    /// byte, as in the C locale.
    pub fn utf8(&self) -> bool {
        ["LC_ALL", "LC_CTYPE", "LANG"]
            .iter()
            .find_map(|name| self.scalar(name).filter(|value| !value.is_empty()))
            .is_some_and(crate::utils::utf8::names_utf8)
    }

    /// A scalar's value, None when unset, hidden or an array: `$X`.
    pub fn scalar(&self, name: &str) -> Option<&[u8]> {
        self.visible(name).and_then(Var::text)
    }

    pub fn indexed(&self, name: &str) -> Option<&Indexed> {
        match self.visible(name)?.value.as_ref()? {
            Value::Indexed(array) => Some(array),
            _ => None,
        }
    }

    /// An indexed array as a read finds it: `PIPESTATUS`, `FUNCNAME` and
    /// `BASH_LINENO` from the shell's own bookkeeping (`special`), else the
    /// variable's.
    pub fn array(&self, name: &str) -> Option<Cow<'_, Indexed>> {
        match self.special(name) {
            Some(array) => Some(Cow::Owned(array)),
            None => self.indexed(name).map(Cow::Borrowed),
        }
    }

    pub fn assoc(&self, name: &str) -> Option<&Assoc> {
        match self.visible(name)?.value.as_ref()? {
            Value::Assoc(map) => Some(map),
            _ => None,
        }
    }

    /// The names a reader lists for one kind of value, sorted: each whose
    /// record, references followed, holds that kind and is not hidden, so
    /// every name listed is one a lookup finds.
    pub fn visible_names(&self, kind: Kind) -> Vec<&str> {
        let mut names: Vec<&str> = self
            .vars
            .keys()
            .filter(|name| {
                self.visible(name)
                    .and_then(|var| var.value.as_ref())
                    .is_some_and(|value| value.kind() == kind)
            })
            .map(AsRef::as_ref)
            .collect();
        names.sort_unstable();
        names
    }

    /// Whether `readonly` marked the name; a hidden name is not, which
    /// would leak it. `follow_ref` asks about a reference's target.
    pub fn is_readonly(&self, name: &str, follow_ref: bool) -> bool {
        let name = if follow_ref { self.deref(name) } else { name };
        !self.hidden(name) && self.record(name).is_some_and(|var| var.has(READONLY))
    }

    /// The readonly variable a write to `name` reaches, which a refusal
    /// names; None when the write lands.
    pub fn frozen(&self, name: &str) -> Option<String> {
        let target = self.deref(name);
        self.is_readonly(target, false).then(|| target.to_owned())
    }

    /// The process environment a command is handed: the exported scalars,
    /// hidden names left out. An exported name with no value is absent.
    pub fn exported(&self) -> Vec<(&str, &[u8])> {
        let mut env: Vec<_> = self
            .vars
            .iter()
            .filter(|(name, var)| var.has(EXPORT) && !self.hidden(name))
            .filter_map(|(name, var)| Some((name.as_ref(), var.text()?)))
            .collect();
        env.sort();
        env
    }

    /// Write a record past the writer's checks: a session being seeded, or
    /// the shell's own bookkeeping (`PWD`, `BASH_REMATCH`).
    pub fn seed(&mut self, name: &str, value: Value) {
        let var = match self.vars.get(name) {
            Some(existing) => existing.holding(Some(value)),
            None => Var {
                value: Some(value),
                ..Var::default()
            },
        };
        if let Some(value) = &var.value {
            self.note_kind(name, value);
            self.restart_seconds(name, value);
        }
        self.note_written(name);
        self.place(name, Some(Arc::new(var)));
    }

    /// `place` for a record a host writes (a prefix assignment's
    /// temporary): a value landing on a special `SECONDS` restarts its
    /// count, as `land` does for the shell's own writes.
    pub fn place_written(&mut self, name: &str, var: Option<Arc<Var>>) -> Option<Arc<Var>> {
        if let Some(value) = var.as_deref().and_then(|var| var.value.as_ref()) {
            self.restart_seconds(name, value);
        }
        self.note_written(name);
        self.place(name, var)
    }

    /// Restart the count of a special `SECONDS` a value lands on, by any
    /// write a prefix assignment included; marking it (`export`) or a scope
    /// putting its record back restarts nothing.
    fn restart_seconds(&mut self, name: &str, value: &Value) {
        if let Value::Scalar(text) = value
            && self.counts_seconds(name)
        {
            let count = self.seconds_from(text);
            self.set_seconds(count);
        }
    }

    /// Turn one attribute on or off, creating the name unset if needed, as
    /// `readonly NAME` on a fresh name does; None only declares it.
    pub fn set_attr(&mut self, name: &str, attr: Option<u8>, on: bool) {
        let mut var = self.record(name).cloned().unwrap_or_default();
        if let Some(attr) = attr {
            if on {
                var.attrs |= attr;
            } else {
                var.attrs &= !attr;
            }
        }
        self.place(name, Some(Arc::new(var)));
    }

    /// End `RANDOM`'s special meaning once a non-scalar lands on it: bash
    /// neither draws nor seeds an array, for good.
    pub fn note_kind(&mut self, name: &str, value: &Value) {
        if name == RANDOM && value.is_array() {
            self.random_seed = Seed::Off;
        }
    }

    /// Store a write the writer allowed: the coerced value on the name's
    /// record, a managed pointer dropped (an agent write shadows it for
    /// this session only), exported under `set -a`.
    pub fn land(&mut self, name: &str, value: Value, allexport: bool) {
        let mut var = match self.vars.get(name) {
            Some(existing) => existing.holding(Some(value)),
            None => Var {
                value: Some(value),
                ..Var::default()
            },
        };
        var.managed = None;
        if allexport {
            var.attrs |= EXPORT;
        }
        if let Some(value) = &var.value {
            self.note_kind(name, value);
            self.restart_seconds(name, value);
        }
        self.note_written(name);
        self.place(name, Some(Arc::new(var)));
    }

    /// The element `slot` of the array `name` holds, None when the record
    /// holds no array of that kind or the slot no element.
    pub fn element(&self, name: &str, slot: &Slot) -> Option<&[u8]> {
        self.record(name)?.value.as_ref()?.element(slot)
    }

    /// Write one element of the array `name` holds in place, or clear it
    /// with None, keeping the indexes after it, as `land` stores a whole
    /// value: the record assigned, a managed pointer dropped, exported
    /// under `set -a`. The table and the record are copied first only
    /// while a fork or a saved scope shares them. False when the record
    /// holds no array of the slot's kind.
    pub fn put_element(
        &mut self,
        name: &str,
        slot: &Slot,
        text: Option<Vec<u8>>,
        allexport: bool,
    ) -> bool {
        if !self
            .record(name)
            .and_then(|var| var.value.as_ref())
            .is_some_and(|value| value.is_array())
        {
            return false;
        }
        let grown = text.as_deref().map_or(0, |text| slot.bytes(text));
        let Some(var) = Arc::make_mut(&mut self.vars).get_mut(name) else {
            return false;
        };
        let var = Arc::make_mut(var);
        let Some(old) = var.value.as_mut().and_then(|value| value.put(slot, text)) else {
            return false;
        };
        let (attrs, managed) = (var.attrs, var.managed.take());
        var.attrs &= !UNASSIGNED;
        if allexport {
            var.attrs |= EXPORT;
        }
        self.held = self.held + grown - old.as_deref().map_or(0, |old| slot.bytes(old));
        if let Some(replaced) = &mut self.replaced {
            let name = name.to_owned();
            replaced.push(Replaced::Element(name, slot.clone(), old, attrs, managed));
        }
        self.stamp = fresh_stamp();
        self.note_written(name);
        true
    }

    /// Append `text` to the scalar `name` holds in place, as `land` stores
    /// the joined value: the record assigned, a managed pointer dropped,
    /// exported under `set -a`. The table and the record are copied first
    /// only while a fork or a saved scope shares them. False when the
    /// record holds no scalar, or is `GLOBIGNORE`, which `place` watches.
    pub fn append_text(&mut self, name: &str, text: &[u8], allexport: bool) -> bool {
        if name == "GLOBIGNORE"
            || !self
                .record(name)
                .is_some_and(|var| matches!(var.value, Some(Value::Scalar(_))))
        {
            return false;
        }
        let Some(var) = Arc::make_mut(&mut self.vars).get_mut(name) else {
            return false;
        };
        if let Some(replaced) = &mut self.replaced {
            replaced.push(Replaced::Record(name.to_owned(), Some(Arc::clone(var))));
        }
        let var = Arc::make_mut(var);
        let Some(Value::Scalar(held)) = var.value.as_mut() else {
            return false;
        };
        held.extend_from_slice(text);
        var.attrs &= !UNASSIGNED;
        var.managed = None;
        if allexport {
            var.attrs |= EXPORT;
        }
        self.held += text.len();
        self.stamp = fresh_stamp();
        self.note_written(name);
        true
    }

    /// A copy for a fork of the session: the same records, a generator that
    /// starts afresh unless `unset RANDOM` ended it, and `LINENO` and
    /// `BASHPID` as special as they were.
    pub fn fork(&self) -> Self {
        let mut forked = Self::new(self.ids.clone());
        forked.vars = self.vars.clone();
        forked.held = self.held;
        forked.stamp = self.stamp;
        forked.pending_dotglob = self.pending_dotglob;
        forked.path_written = self.path_written;
        forked.hidden = self.hidden.clone();
        forked.pipe_status = self.pipe_status.clone();
        forked.function_names = self.function_names.clone();
        forked.source_files = self.source_files.clone();
        forked.call_lines = self.call_lines.clone();
        forked.line = self.line;
        forked.bash_pid = self.bash_pid;
        forked.now_us = self.now_us;
        forked.started_us = self.started_us;
        forked.seconds = self.seconds;
        forked.seconds_read = self.seconds_read.clone();
        forked.plain = self.plain.clone();
        forked.voice = self.voice.clone();
        if self.random_seed == Seed::Off {
            forked.random_seed = Seed::Off;
        }
        forked
    }

    /// A child shell's copy (a subshell, a command substitution): the
    /// scopes too, and `$RANDOM` starting a new sequence at its next draw
    /// rather than seeding from the value it holds now.
    pub fn subshell(&self) -> Self {
        let mut child = self.clone();
        child.replaced = None;
        child.reached = Vec::new();
        // A call's temporary environment is an ordinary saved scope in the
        // child: `export x` there keeps what the call saved under it.
        for frame in &mut child.frames {
            frame.temp = false;
        }
        if child.random_seed != Seed::Off {
            child.random_state = None;
            child.random_last = 0;
            child.first_seed = None;
            child.random_seed = match self.record(RANDOM).and_then(Var::text) {
                Some(word) => Seed::Word(word.to_vec()),
                None => Seed::Fresh,
            };
        }
        child
    }

    /// The `-i` coercion of one value, as one evaluation: against the
    /// visible session, inside a `declare -g` against the function's
    /// scope, keeping the writes it made in `coercion` (bash binds `x` in
    /// `n='x=5'`, before an error too).
    pub fn evaluate_integer(
        &mut self,
        coercion: &mut Coercion,
        text: &[u8],
        added: Option<&[u8]>,
    ) -> Result<Vec<u8>, arith::Error> {
        let globals = self.step_back();
        let outcome = self.arith(&mut coercion.draws, text, added, false, true);
        self.step_forward(globals);
        coercion.writes.extend(outcome.writes);
        outcome.value.map(|value| value.to_string().into_bytes())
    }

    /// Shape one scalar as its name's attributes say, at the write, as
    /// bash does: integer first, then case, which in the C locale changes
    /// only ASCII letters.
    /// Shape one text as attributes `attrs` say: evaluated under `-i`
    /// (`added` an integer `+=`'s text), cased under `-l` or `-u`.
    pub fn coerce_text(
        &mut self,
        coercion: &mut Coercion,
        text: Vec<u8>,
        attrs: u8,
        added: Option<&[u8]>,
    ) -> Result<Vec<u8>, arith::Error> {
        if attrs & (INTEGER | LOWER | UPPER) == 0 {
            return Ok(text);
        }
        let text = if attrs & INTEGER != 0 {
            self.evaluate_integer(coercion, &text, added)?
        } else {
            text
        };
        let utf8 = self.utf8();
        Ok(match (attrs & LOWER != 0, attrs & UPPER != 0) {
            (true, _) if utf8 => recase(&text, str::to_lowercase),
            (true, _) => text.to_ascii_lowercase(),
            (_, true) if utf8 => recase(&text, str::to_uppercase),
            (_, true) => text.to_ascii_uppercase(),
            _ => text,
        })
    }

    /// Shape a value as its name's attributes say: an array per element,
    /// only the elements `assigned` names when it names some (bash shapes
    /// a value when it is assigned, so `declare -i a; a[0]=9` never
    /// evaluates a stored `a[1]` again).
    pub fn coerce(
        &mut self,
        coercion: &mut Coercion,
        value: Value,
        attrs: u8,
        added: Option<&[u8]>,
        assigned: Option<&Assigned>,
    ) -> Result<Value, arith::Error> {
        if attrs & (INTEGER | LOWER | UPPER) == 0 {
            return Ok(value);
        }
        Ok(match value {
            Value::Scalar(text) => Value::Scalar(self.coerce_text(coercion, text, attrs, added)?),
            Value::Indexed(array) => {
                let mut out = Indexed::default();
                for (index, text) in array.0 {
                    let skip =
                        matches!(assigned, Some(Assigned::Indexes(set)) if !set.contains(&index));
                    let text = if skip {
                        text
                    } else {
                        self.coerce_text(coercion, text, attrs, added)?
                    };
                    out.set(index, text);
                }
                Value::Indexed(out)
            }
            Value::Assoc(map) => {
                let mut out = Assoc::default();
                for (key, text) in *map {
                    let skip = matches!(assigned, Some(Assigned::Keys(set)) if !set.contains(&key));
                    let text = if skip {
                        text
                    } else {
                        self.coerce_text(coercion, text, attrs, added)?
                    };
                    out.set(key, text);
                }
                Value::Assoc(Box::new(out))
            }
        })
    }

    /// The scalar an array conversion keeps as element 0; for a live
    /// `RANDOM` the read draws (`RANDOM[1]=5` leaves `[0]` one draw).
    pub fn conversion_scalar(&mut self, name: &str) -> Result<Option<Vec<u8>>, arith::Error> {
        if name == RANDOM {
            if let Some(value) = self.next_random()? {
                return Ok(Some(value.to_string().into_bytes()));
            }
        }
        Ok(self.record(name).and_then(Var::text).map(<[u8]>::to_vec))
    }
}

/// Case-convert the UTF-8 runs of `text`, any other byte kept as it is.
fn recase(text: &[u8], convert: fn(&str) -> String) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len());
    for chunk in text.utf8_chunks() {
        out.extend_from_slice(convert(chunk.valid()).as_bytes());
        out.extend_from_slice(chunk.invalid());
    }
    out
}

/// An `-i` coercion's evaluations: their `RANDOM` reads and the writes they
/// made, which land before the value they were made for.
#[derive(Debug, Default)]
pub struct Coercion {
    pub draws: Draws,
    pub writes: Vec<arith::Write>,
}

/// An associative subscript with one surrounding quote pair removed: an
/// arithmetic reference carries its subscript as typed (`m["x"]`).
pub fn strip_key_quotes(text: &[u8]) -> &[u8] {
    match text {
        [open, inner @ .., close] if open == close && matches!(open, b'"' | b'\'') => inner,
        _ => text,
    }
}

impl Store {
    /// Whether `RANDOM` is special here: not hidden, not ended.
    pub(super) fn random_special(&self, name: &str) -> bool {
        name == RANDOM && !self.hidden(name) && self.random_seed != Seed::Off
    }

    /// One `$RANDOM` read: a draw from the generator, or None once it is
    /// no longer special, or hidden. A value the host seeded is consumed on
    /// its first read; a seed that does not evaluate is an arithmetic error.
    pub fn next_random(&mut self) -> Result<Option<u32>, arith::Error> {
        let stored = self.scalar(RANDOM).map(<[u8]>::to_vec);
        if !self.random_special(RANDOM) || (stored.is_none() && self.random_seed != Seed::Fresh) {
            return Ok(None);
        }
        let reseed = match (&stored, &self.random_seed) {
            (Some(word), Seed::Word(seed)) if word == seed => None,
            (Some(word), _) => Some(self.seed_from(word)?),
            (None, _) => None,
        };
        let (state, last) = match (reseed, self.random_state) {
            (Some(seed), _) => (seed, 0),
            (None, None) => (*self.first_seed.get_or_insert_with(|| (self.ids)()), 0),
            (None, Some(state)) => (state, self.random_last),
        };
        let (state, value) = draw(state, last);
        self.random_state = Some(state);
        self.random_last = value;
        let word = value.to_string().into_bytes();
        let var = match self.vars.get(RANDOM) {
            Some(existing) => existing.holding(Some(Value::Scalar(word.clone()))),
            None => Var::scalar(word.clone()),
        };
        self.place(RANDOM, Some(Arc::new(var)));
        self.random_seed = Seed::Word(word);
        Ok(Some(value))
    }

    /// `$RANDOM`'s generator and record, for `set_generator`.
    pub fn generator(&self) -> Generator {
        (
            self.random_state,
            self.random_last,
            self.random_seed.clone(),
            self.vars.get(RANDOM).cloned(),
        )
    }

    /// Put the generator back where what drew from it runs again.
    pub fn set_generator(&mut self, (state, last, seed, record): Generator) {
        (self.random_state, self.random_last, self.random_seed) = (state, last, seed);
        if self.vars.get(RANDOM) != record.as_ref() {
            self.place(RANDOM, record);
        }
    }

    /// Seed the generator at a `RANDOM=` write: the word's value
    /// modulo 2^32, the sequence restarting.
    pub fn seed_random(&mut self, word: Vec<u8>, state: u32) {
        self.random_state = Some(state);
        self.random_seed = Seed::Word(word);
        self.random_last = 0;
    }

    /// Whether a write to RANDOM seeds it now.
    pub fn seeds_random(&self, name: &str) -> bool {
        name == RANDOM && self.random_seed != Seed::Off
    }

    /// Replay an evaluation's scratch draws on the generator, once the
    /// writer landed the seed it assigned: the session ends seeded and advanced by
    /// every read since, as bash's does.
    pub fn settle(&mut self, draws: &mut Draws) -> Result<(), arith::Error> {
        let Some(seeded) = draws.seeded.take() else {
            return Ok(());
        };
        if self.random_seed != Seed::Word(seeded.into_bytes()) {
            return Ok(());
        }
        for _ in 0..std::mem::take(&mut draws.count) {
            self.next_random()?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> Store {
        Store::new(Arc::new(|| 7))
    }

    fn scalar(store: &Store, name: &str) -> Option<String> {
        store
            .scalar(name)
            .map(|text| String::from_utf8_lossy(text).into_owned())
    }

    #[test]
    fn letters_print_in_bash_order() {
        assert_eq!(letters(UPPER | EXPORT | INTEGER | READONLY), "irxu");
        assert_eq!(attrs_of("xri?"), INTEGER | READONLY | EXPORT);
        let var = Var {
            value: Some(Value::Indexed(Indexed::dense([b"x".to_vec()]))),
            attrs: EXPORT,
            managed: None,
        };
        assert_eq!(var.cluster(), "ax");
    }

    // bash empties its command table on any write to PATH, the same value
    // included, so the host asks after every write lands, not what changed.
    #[test]
    fn a_write_to_path_is_taken_once() {
        let mut store = store();
        assert!(!store.take_path_written());
        store.land("PATH", Value::Scalar(b"/bin".to_vec()), false);
        store.land("HOME", Value::Scalar(b"/root".to_vec()), false);
        assert!(store.take_path_written());
        assert!(!store.take_path_written());
        store.set_attr("PATH", Some(EXPORT), true);
        assert!(!store.take_path_written());
        assert!(store.append_text("PATH", b"", false));
        assert!(store.fork().take_path_written());
        assert!(store.take_path_written());
        store.drop_var("PATH");
        assert!(store.take_path_written());
    }

    #[test]
    fn indexed_arrays_are_sparse() {
        let mut array = Indexed::default();
        array.set(9, b"j".to_vec());
        array.set(1, b"b".to_vec());
        array.set(3, b"d".to_vec());
        assert_eq!(array.extent(), 10);
        assert_eq!(array.slice(2, None), vec![&b"d"[..], b"j"]);
        assert_eq!(array.slice(-9, Some(-1)), vec![&b"b"[..], b"d"]);
        assert_eq!(array.slice(-11, None), Vec::<&[u8]>::new());
        array.0.remove(&9);
        assert_eq!(array.extent(), 4);
        assert_eq!(array.back(-4), 0);
        assert_eq!(array.back(-5), -1);
        array.set(i64::MAX, b"x".to_vec());
        assert_eq!(array.extent(), i128::from(i64::MAX) + 1);
        assert_eq!(array.back(-1), i64::MAX);
        assert_eq!(array.back(i64::MIN), 0);
        assert_eq!(array.slice(-1, None), vec![&b"x"[..]]);
        assert_eq!(array.slice(0, None), vec![&b"b"[..], b"d", b"x"]);
    }

    #[test]
    fn assoc_keeps_first_assignment_order() {
        let mut map: Assoc = [
            (b"b".to_vec(), b"1".to_vec()),
            (b"a".to_vec(), b"2".to_vec()),
        ]
        .into_iter()
        .collect();
        map.set(b"b".to_vec(), b"3".to_vec());
        map.set(b"c".to_vec(), b"4".to_vec());
        assert_eq!(map.remove(b"a"), Some(b"2".to_vec()));
        let keys: Vec<_> = map.iter().map(|(k, _)| k.to_vec()).collect();
        assert_eq!(keys, vec![b"b".to_vec(), b"c".to_vec()]);
        assert_eq!(map.get(b"c"), Some(&b"4"[..]));
        let keys: Vec<Vec<u8>> = (0..20).map(|n| format!("k{n}").into_bytes()).collect();
        for key in &keys {
            map.set(key.clone(), b"v".to_vec());
        }
        for key in &keys[..18] {
            map.remove(key);
        }
        let kept: Vec<_> = map.iter().map(|(k, _)| k.to_vec()).collect();
        assert_eq!(
            kept,
            vec![
                b"b".to_vec(),
                b"c".to_vec(),
                keys[18].clone(),
                keys[19].clone()
            ]
        );
        assert_eq!((map.len(), map.get(&keys[19])), (4, Some(&b"v"[..])));
    }

    #[test]
    fn an_element_lands_in_place_unless_a_fork_shares_the_record() {
        let mut store = store();
        store.seed("a", Value::Indexed(Indexed::dense([b"x".to_vec()])));
        let record = Arc::as_ptr(&store.vars["a"]);
        let stamp = store.stamp();
        assert!(store.put_element("a", &Slot::Index(5), Some(b"yz".to_vec()), false));
        assert!(std::ptr::eq(record, Arc::as_ptr(&store.vars["a"])));
        assert_ne!(store.stamp(), stamp);
        assert_eq!(store.held(), 1 + 2 + 3);
        let forked = store.fork();
        assert_eq!(forked.stamp(), store.stamp());
        assert!(store.put_element("a", &Slot::Index(0), None, false));
        assert_eq!(forked.indexed("a").map(Indexed::count), Some(2));
        assert_eq!(store.indexed("a").map(Indexed::count), Some(1));
        assert_eq!(store.held(), 1 + 3);
        let key = Slot::Key(b"k".to_vec());
        assert!(!store.put_element("a", &key, Some(b"v".to_vec()), false));
    }

    #[test]
    fn references_follow_and_cycles_read_unset() {
        let mut store = store();
        store.seed("v", Value::Scalar(b"x".to_vec()));
        store.seed("r", Value::Scalar(b"v".to_vec()));
        store.set_attr("r", Some(NAMEREF), true);
        assert_eq!(scalar(&store, "r").as_deref(), Some("x"));
        store.seed("a", Value::Scalar(b"b".to_vec()));
        store.set_attr("a", Some(NAMEREF), true);
        store.seed("b", Value::Scalar(b"a".to_vec()));
        store.set_attr("b", Some(NAMEREF), true);
        assert_eq!(store.deref("a"), "");
        assert_eq!(store.target("a"), "a");
        assert_eq!(scalar(&store, "a"), None);
    }

    #[test]
    fn names_list_what_a_lookup_finds() {
        let mut store = store();
        store.seed("s", Value::Scalar(b"x".to_vec()));
        store.seed("arr", Value::Indexed(Indexed::dense([b"p".to_vec()])));
        store.seed("SECRET", Value::Scalar(b"k".to_vec()));
        store.seed("r", Value::Scalar(b"arr".to_vec()));
        store.set_attr("r", Some(NAMEREF), true);
        store.set_attr("d", None, true);
        store.hide_vars(&["SECRET".to_owned()], &[]);
        assert_eq!(store.visible_names(Kind::Scalar), vec!["s"]);
        assert_eq!(store.visible_names(Kind::Indexed), vec!["arr", "r"]);
        assert!(store.visible_names(Kind::Assoc).is_empty());
    }

    #[test]
    fn held_bytes_follow_every_change() {
        let mut store = store();
        store.seed("AB", Value::Scalar(b"xyz".to_vec()));
        assert_eq!(store.held(), 5);
        store.seed(
            "A",
            Value::Indexed(Indexed::dense([b"".to_vec(), b"q".to_vec()])),
        );
        assert_eq!(store.held(), 5 + 1 + 1 + 2);
        store.place("AB", None);
        assert_eq!(store.held(), 4);
    }

    #[test]
    fn forks_share_records_until_one_writes() {
        let mut store = store();
        store.seed("x", Value::Scalar(b"1".to_vec()));
        store.seed("y", Value::Scalar(b"2".to_vec()));
        let mut child = store.subshell();
        let forked = store.fork();
        assert!(Arc::ptr_eq(&store.vars, &child.vars));
        assert!(Arc::ptr_eq(&store.vars, &forked.vars));
        child.seed("x", Value::Scalar(b"three".to_vec()));
        child.drop_var("y");
        assert_eq!(store.scalar("x"), Some(&b"1"[..]));
        assert_eq!(store.scalar("y"), Some(&b"2"[..]));
        assert_eq!(forked.scalar("x"), Some(&b"1"[..]));
        assert_eq!(child.scalar("x"), Some(&b"three"[..]));
        assert_eq!(child.scalar("y"), None);
        assert_eq!((store.held(), child.held()), (4, 6));
        store.seed("z", Value::Scalar(b"3".to_vec()));
        assert!(Arc::ptr_eq(&store.vars["y"], &forked.vars["y"]));
        assert_eq!(forked.scalar("z"), None);
    }

    #[test]
    fn an_attempt_undone_leaves_the_store_as_it_was() {
        let mut store = store();
        store.seed("x", Value::Scalar(b"1".to_vec()));
        store.seed("gone", Value::Scalar(b"2".to_vec()));
        store.seed(
            "a",
            Value::Indexed(Indexed::dense([b"p".to_vec(), b"q".to_vec()])),
        );
        store.set_attr("a", Some(UNASSIGNED), true);
        let saved = store.fork();
        let before = store.attempt();
        store.enter();
        store.shadow("x", false);
        store.seed("x", Value::Scalar(b"local".to_vec()));
        assert!(store.append_text("x", b" more", false));
        assert!(store.put_element("a", &Slot::Index(1), Some(b"changed".to_vec()), true));
        assert!(store.put_element("a", &Slot::Index(7), Some(b"new".to_vec()), false));
        store.seed("new", Value::Scalar(b"3".to_vec()));
        store.drop_var("gone");
        store.undo(before);
        assert!(!store.in_function());
        assert_eq!(store.vars, saved.vars);
        assert_eq!((store.held(), store.stamp), (saved.held(), saved.stamp));
        let before = store.attempt();
        store.seed("x", Value::Scalar(b"kept".to_vec()));
        store.keep();
        drop(before);
        assert!(store.replaced.is_none());
        assert_eq!(store.scalar("x"), Some(&b"kept"[..]));
    }

    #[test]
    fn a_profile_taken_on_during_an_attempt_stays_through_its_undo() {
        let mut store = store();
        store.seed("TOKEN", Value::Scalar(b"t".to_vec()));
        let before = store.attempt();
        store.hide_vars(&["TOKEN".to_owned()], &[]);
        store.seed("x", Value::Scalar(b"1".to_vec()));
        store.undo(before);
        assert_eq!(scalar(&store, "x"), None);
        assert_eq!(scalar(&store, "TOKEN"), None);
    }

    #[test]
    fn a_draw_undone_draws_the_same_again() {
        let asked = Arc::new(AtomicU64::new(0));
        let counted = Arc::clone(&asked);
        let mut store = Store::new(Arc::new(move || {
            counted.fetch_add(1, Ordering::Relaxed) as u32 + 7
        }));
        let before = store.attempt();
        let drawn = store.next_random().unwrap();
        store.undo(before);
        assert!(store.record(RANDOM).is_none());
        let generator = store.generator();
        assert_eq!(store.next_random().unwrap(), drawn);
        store.set_generator(generator);
        assert!(store.record(RANDOM).is_none());
        assert_eq!(store.next_random().unwrap(), drawn);
        assert_eq!(asked.load(Ordering::Relaxed), 1);
        store.subshell().next_random().unwrap();
        assert_eq!(asked.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn a_fork_holds_the_same_records_until_one_changes_and_stays() {
        let mut store = store();
        store.seed("x", Value::Scalar(b"1".to_vec()));
        let saved = store.fork();
        assert!(store.same_records(&saved));
        store.drop_var("absent");
        assert!(store.same_records(&saved));
        let old = store.place("x", Some(Arc::new(Var::scalar("2"))));
        assert!(!store.same_records(&saved));
        store.place("x", old);
        store.place("y", Some(Arc::new(Var::scalar("3"))));
        store.place("y", None);
        assert!(store.same_records(&saved));
        store.seed("x", Value::Scalar(b"1".to_vec()));
        assert!(store.same_records(&saved));
        store.set_attr("x", Some(EXPORT), true);
        assert!(!store.same_records(&saved));
        assert!(saved.same_records(&saved.fork()));
    }

    #[test]
    fn a_prefix_scope_holds_what_it_set_aside_until_it_closes() {
        let mut store = store();
        store.seed("x", Value::Scalar(b"old".to_vec()));
        assert_eq!(store.held(), 4);
        let temp = store.open_temp();
        store.save_temp(temp, "x");
        store.seed("x", Value::Scalar(b"new!".to_vec()));
        assert_eq!(store.held(), 5 + 4);
        store.enter();
        store.reach_global(&["x".to_owned()]);
        assert_eq!(store.held(), 4 + 5);
        store.seed("x", Value::Scalar(b"global".to_vec()));
        assert_eq!(store.held(), 7 + 4 + 5);
        store.unreach();
        assert_eq!(store.held(), 5 + 7);
        store.leave(None);
        store.close_temp(temp);
        assert_eq!(store.held(), 7);
    }

    #[test]
    fn a_fetched_secret_saves_as_its_pointer() {
        let mut store = store();
        let pointer = Managed {
            source: "aws-sm".into(),
            reference: "prod".into(),
            key: String::new(),
            eager: false,
        };
        let managed = |value: Option<Value>, reference: &str| {
            Arc::new(Var {
                value,
                managed: Some(Box::new(Managed {
                    reference: reference.into(),
                    ..pointer.clone()
                })),
                ..Var::default()
            })
        };
        store.place("TOKEN", Some(managed(None, "prod")));
        let saved = store.fork();
        store.place(
            "TOKEN",
            Some(managed(Some(Value::Scalar(b"s3cret".to_vec())), "prod")),
        );
        assert!(store.same_records(&saved));
        store.place("TOKEN", Some(managed(None, "dev")));
        assert!(!store.same_records(&saved));
        store.land("TOKEN", Value::Scalar(b"mine".to_vec()), false);
        assert!(!store.same_records(&saved));
    }

    #[test]
    fn exported_lists_set_exported_scalars() {
        let mut store = store();
        store.seed("X", Value::Scalar(b"hello".to_vec()));
        store.land("Y", Value::Scalar(b"world".to_vec()), true);
        store.set_attr("Z", Some(EXPORT), true);
        assert_eq!(store.exported(), vec![("Y", &b"world"[..])]);
    }

    #[test]
    fn unset_in_function_reveals_the_enclosing_scope() {
        let mut store = store();
        store.seed("x", Value::Scalar(b"old".to_vec()));
        let temp = store.open_temp();
        store.save_temp(temp, "x");
        store.seed("x", Value::Scalar(b"pre".to_vec()));
        let outer = store.enter();
        assert!(store.in_call_env("x"));
        store.drop_var("x");
        assert_eq!(scalar(&store, "x").as_deref(), Some("old"));
        store.leave(outer);
        store.close_temp(temp);
        assert_eq!(scalar(&store, "x").as_deref(), Some("old"));
    }

    #[test]
    fn locals_shadow_and_come_back() {
        let mut store = store();
        store.seed("v", Value::Scalar(b"global".to_vec()));
        let outer = store.enter();
        store.shadow("v", false);
        store.seed("v", Value::Scalar(b"local".to_vec()));
        store.drop_var("v");
        assert_eq!(scalar(&store, "v"), None);
        store.leave(outer);
        assert_eq!(scalar(&store, "v").as_deref(), Some("global"));
    }

    #[test]
    fn declare_g_reaches_past_the_local() {
        let mut store = store();
        let outer = store.enter();
        store.shadow("G", false);
        store.seed("G", Value::Scalar(b"5".to_vec()));
        store.reach_global(&["G".to_owned()]);
        assert_eq!(scalar(&store, "G"), None);
        store.seed("G", Value::Scalar(b"1".to_vec()));
        store.unreach();
        assert_eq!(scalar(&store, "G").as_deref(), Some("5"));
        store.leave(outer);
        assert_eq!(scalar(&store, "G").as_deref(), Some("1"));
    }

    #[test]
    fn random_matches_bash_after_a_seed() {
        let mut store = store();
        store.seed(RANDOM, Value::Scalar(b"42".to_vec()));
        let draws: Vec<u32> = (0..3)
            .map(|_| store.next_random().unwrap().unwrap())
            .collect();
        assert_eq!(draws, vec![17772, 26794, 1435]);
        store.drop_var(RANDOM);
        assert_eq!(store.next_random().unwrap(), None);
        let mut hidden = self::store();
        hidden.hide_vars(&[RANDOM.to_owned()], &[]);
        assert_eq!(hidden.next_random().unwrap(), None);
        assert_eq!(hidden.scalar(RANDOM), None);
    }

    #[test]
    fn integer_coercion_reads_the_session_and_keeps_its_writes() {
        let mut store = store();
        store.seed("x", Value::Scalar(b"4".to_vec()));
        let mut coercion = Coercion::default();
        let value = store
            .coerce(
                &mut coercion,
                Value::Scalar(b"y=x*2, y+1".to_vec()),
                INTEGER,
                None,
                None,
            )
            .unwrap();
        assert_eq!(value, Value::Scalar(b"9".to_vec()));
        assert_eq!(coercion.writes.len(), 1);
        assert_eq!(coercion.writes[0].name, "y");
        let mut lower = |store: &mut Store| {
            store
                .coerce(
                    &mut coercion,
                    Value::Scalar("ÀBC\u{3A3}".into()),
                    LOWER,
                    None,
                    None,
                )
                .unwrap()
        };
        assert_eq!(lower(&mut store), Value::Scalar("Àbc\u{3A3}".into()));
        store.seed("LC_ALL", Value::Scalar(b"C.UTF-8".to_vec()));
        assert_eq!(lower(&mut store), Value::Scalar("àbcς".into()));
    }

    #[test]
    fn arithmetic_reads_the_shell_s_own_arrays() {
        let mut store = store();
        store.set_specials(
            vec![1, 0],
            Some(vec![b"f".to_vec(), b"main".to_vec()]),
            vec![4],
            0,
            0,
            Vec::new(),
        );
        let mut draws = Draws::default();
        let outcome = store.arith(
            &mut draws,
            b"PIPESTATUS[0] * 10 + PIPESTATUS[1] + PIPESTATUS + PIPESTATUS[-2]",
            None,
            false,
            false,
        );
        assert_eq!(outcome.value.unwrap(), 12);
        store.set_specials(vec![3], None, Vec::new(), 0, 0, Vec::new());
        let outcome = store.arith(
            &mut draws,
            b"PIPESTATUS[0] + FUNCNAME[0]",
            None,
            false,
            false,
        );
        assert_eq!(outcome.value.unwrap(), 3);
        store.seed("r", Value::Scalar(b"PIPESTATUS".to_vec()));
        store.set_attr("r", Some(NAMEREF), true);
        assert_eq!(store.special("r"), Some(Indexed::dense([b"3".to_vec()])));
        let outcome = store.arith(&mut draws, b"r[-1] + r", None, false, false);
        assert_eq!(outcome.value.unwrap(), 6);
        store.hide_vars(&["PIPESTATUS".to_owned()], &[]);
        assert_eq!(store.special("PIPESTATUS"), None);
        assert_eq!(store.special("r"), None);
    }

    #[test]
    fn lineno_and_bashpid_compute_until_unset_or_made_local() {
        let mut store = store();
        store.set_specials(
            Vec::new(),
            None,
            Vec::new(),
            7,
            42,
            b"bash: line 7: ".to_vec(),
        );
        store.seed("r", Value::Scalar(b"LINENO".to_vec()));
        store.set_attr("r", Some(NAMEREF), true);
        assert_eq!(store.dynamic(LINENO), Some(b"7".to_vec()));
        assert_eq!(store.dynamic("r"), Some(b"7".to_vec()));
        assert_eq!(store.dynamic(BASHPID), Some(b"42".to_vec()));
        let mut draws = Draws::default();
        let outcome = store.arith(&mut draws, b"LINENO * 100 + BASHPID", None, false, false);
        assert_eq!(outcome.value.unwrap(), 742);

        let outer = store.enter();
        store.shadow(LINENO, false);
        store.shadow(BASHPID, true);
        assert_eq!(store.dynamic(LINENO), None);
        assert_eq!(store.dynamic(BASHPID), Some(b"42".to_vec()));
        store.drop_var(BASHPID);
        assert_eq!(store.dynamic(BASHPID), None);
        store.leave(outer);
        assert_eq!(store.dynamic(LINENO), Some(b"7".to_vec()));
        assert_eq!(store.dynamic(BASHPID), Some(b"42".to_vec()));

        store.drop_var(LINENO);
        let outer = store.enter();
        store.shadow(LINENO, true);
        assert_eq!(store.dynamic(LINENO), None);
        store.leave(outer);
        assert_eq!(store.subshell().dynamic(LINENO), None);
        store.hide_vars(&[BASHPID.to_owned()], &[]);
        assert_eq!(store.dynamic(BASHPID), None);
    }

    #[test]
    fn the_clock_s_names_read_the_host_s_clock() {
        let mut store = store();
        assert_eq!(store.dynamic(SECONDS), None);
        assert_eq!(store.dynamic(EPOCHSECONDS), None);
        assert!(!store.is_dynamic(EPOCHREALTIME));
        store.set_clock(1_700_000_003_250_000, 1_700_000_000_500_000);
        assert_eq!(store.dynamic(SECONDS), Some(b"2".to_vec()));
        assert_eq!(store.dynamic(EPOCHSECONDS), Some(b"1700000003".to_vec()));
        assert_eq!(
            store.dynamic(EPOCHREALTIME),
            Some(b"1700000003.250000".to_vec())
        );
        assert_eq!(store.dynamic(SRANDOM), Some(b"7".to_vec()));
        let mut draws = Draws::default();
        let outcome = store.arith(&mut draws, b"SECONDS + 1", None, false, false);
        assert_eq!(outcome.value.unwrap(), 3);
        assert!(store.computed().any(|name| name == EPOCHSECONDS));
    }

    #[test]
    fn seconds_counts_on_from_what_was_assigned_in_any_shell() {
        let mut store = store();
        store.set_clock(15_000_000, 14_000_000);
        assert_eq!(store.dynamic(SECONDS), Some(b"1".to_vec()));
        assert!(!store.seconds_assigned());
        store.set_clock(10_000_000, 1_000_000);
        store.set_seconds(100);
        store.set_clock(12_500_000, 1_000_000);
        assert_eq!(store.dynamic(SECONDS), Some(b"102".to_vec()));
        assert!(store.seconds_assigned());
        store.set_clock(15_000_000, 14_000_000);
        assert_eq!(store.dynamic(SECONDS), Some(b"105".to_vec()));
    }

    #[test]
    fn the_clock_s_names_end_at_unset_and_an_unadorned_local() {
        let mut store = store();
        store.set_clock(5_000_000, 1_000_000);
        let outer = store.enter();
        store.shadow(SECONDS, false);
        assert_eq!(store.dynamic(SECONDS), None);
        store.leave(outer);
        assert_eq!(store.dynamic(SECONDS), Some(b"4".to_vec()));
        store.drop_var(EPOCHSECONDS);
        assert_eq!(store.dynamic(EPOCHSECONDS), None);
        assert!(!store.computed().any(|name| name == EPOCHSECONDS));
        assert!(store.fork().dynamic(SECONDS).is_some());
        store.hide_vars(&[SRANDOM.to_owned()], &[]);
        assert_eq!(store.dynamic(SRANDOM), None);
    }

    #[test]
    fn a_host_written_seconds_restarts_its_count() {
        let mut store = store();
        store.set_clock(9_000_000, 1_000_000);
        store.dynamic(SECONDS);
        store.place_written(SECONDS, Some(Arc::new(Var::scalar("100"))));
        store.set_clock(10_000_000, 1_000_000);
        assert_eq!(store.dynamic(SECONDS), Some(b"101".to_vec()));
    }

    #[test]
    fn a_shell_starts_counting_from_an_imported_seconds() {
        let mut store = store();
        store.seed(SECONDS, Value::Scalar(b"40".to_vec()));
        store.set_clock(10_000_000, 10_000_000);
        assert_eq!(store.dynamic(SECONDS), Some(b"40".to_vec()));
        store.set_clock(11_000_000, 10_000_000);
        assert_eq!(store.dynamic(SECONDS), Some(b"41".to_vec()));
    }

    #[test]
    fn marking_seconds_keeps_its_count() {
        let mut store = store();
        store.set_clock(9_000_000, 1_000_000);
        store.land(SECONDS, Value::Scalar(b"10".to_vec()), false);
        store.set_clock(10_000_000, 1_000_000);
        store.set_attr(SECONDS, Some(EXPORT), true);
        assert_eq!(store.dynamic(SECONDS), Some(b"11".to_vec()));
    }

    #[test]
    fn a_prefix_seconds_counts_for_its_call_and_its_scope_puts_it_back() {
        let mut store = store();
        store.set_clock(10_000_000, 1_000_000);
        store.set_seconds(10);
        let temp = store.open_temp();
        store.save_temp(temp, SECONDS);
        store.seed(SECONDS, Value::Scalar(b"100".to_vec()));
        store.set_clock(12_000_000, 1_000_000);
        assert_eq!(store.dynamic(SECONDS), Some(b"102".to_vec()));
        store.close_temp(temp);
        assert_eq!(store.dynamic(SECONDS), Some(b"12".to_vec()));
    }

    #[test]
    fn scopes_a_host_names_wrongly_change_nothing() {
        let mut store = store();
        store.seed("x", Value::Scalar(b"1".to_vec()));
        store.save_temp(9, "x");
        let temp = store.open_temp();
        store.save_temp(temp, LINENO);
        store.leave(Some(9));
        assert!(!store.in_function());
        store.shadow("x", false);
        assert_eq!(store.locals(), Vec::<String>::new());
        assert_eq!(scalar(&store, "x").as_deref(), Some("1"));
    }

    #[test]
    fn negative_subscripts_count_back_or_fail() {
        let mut store = store();
        store.seed(
            "a",
            Value::Indexed(Indexed::dense([b"p".to_vec(), b"q".to_vec()])),
        );
        let mut draws = Draws::default();
        let outcome = store.arith(&mut draws, b"a[-1]", None, false, false);
        assert_eq!(outcome.value.ok(), Some(0));
        store.seed(
            "n",
            Value::Indexed(Indexed::dense([b"5".to_vec(), b"6".to_vec()])),
        );
        let outcome = store.arith(&mut draws, b"n[-1] + n", None, false, false);
        assert_eq!(outcome.value.ok(), Some(11));
        let outcome = store.arith(&mut draws, b"n[-3]", None, false, false);
        match outcome.value {
            Err(arith::Error::Arith {
                reason, expression, ..
            }) => {
                assert_eq!(reason, "bad array subscript");
                assert_eq!(expression, b"n[-3]");
            }
            _ => panic!("expected a bad subscript"),
        }
    }

    #[test]
    fn a_key_loses_one_pair_of_quotes() {
        assert_eq!(strip_key_quotes(b"\"x\""), b"x");
        assert_eq!(strip_key_quotes(b"'x\""), b"'x\"");
    }
}
