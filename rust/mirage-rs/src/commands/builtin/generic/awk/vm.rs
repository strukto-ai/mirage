use std::borrow::Cow;
use std::ops::Range;

use super::buffer::Buffer;
use super::compile::{
    ARGC, ARGV, Arr, CONVFMT, Code, ENVIRON, FILENAME, FS, Math, OFMT, OFS, ORS, Op, RLENGTH, RS,
    RSTART, SUBSEP, Var,
};
use super::format::{Formatter, NumberText, Output, Print};
use super::io::{
    Io, Next, Ordered, OutFile, OutPipe, Reader, Retired, STDERR_NAME, STDIN_NAMES, STDOUT_NAMES,
};
use super::parser::{Cmp, GetlineKind, RedirKind};
use super::text::no_memory;
use super::text::{
    COMPILE_FAILED, IndexSearch, Regexes, SplitScan, StringWork, Substitution, View,
    split_assignment, substr,
};
use super::value::{
    NumberScan, Text, Value, compare_numbers, default_number, string, strnum, to_int,
};
use crate::constants::{FLUSH, KEPT, MAX_HELD};
use crate::request::{Opening, Request, WriteMode};
use crate::utils::regex::Step as SearchStep;

const MAX_CALL_DEPTH: usize = 100;

/// The most fields a record may be given; mawk 1.3.4 crashes well past
/// this rather than refusing.
const MAX_FIELDS: usize = 1 << 22;

/// The most arguments a `print` argument list kept for reuse may hold
/// room for.
const SPARE_ARGS: usize = 64;

/// Bytes an element costs beyond its key and value, measured as RSS growth per element.
const ENTRY: usize = 180;

#[derive(Default)]
struct Slot {
    scalar: Option<Value>,
    array: Option<usize>,
}

struct Frame {
    ret: usize,
    stack: usize,
    locals: usize,
    iters: usize,
    arrays: Vec<usize>,
}

struct Iter {
    keys: Vec<Text>,
    at: usize,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Begin,
    Main,
    End,
}

#[derive(Default)]
struct RecordJoin {
    planned: usize,
    length: usize,
    body: Option<Vec<u8>>,
    field: usize,
    separator: bool,
    offset: usize,
}

/// The current record: `$0` as read or rebuilt, and its fields, split
/// with the FS and RS in force when it arrived.
#[derive(Default)]
struct Record {
    text: Text,
    ranges: Buffer<Range<usize>>,
    fields: Buffer<Text>,
    selected: Option<(usize, Text)>,
    view: Option<View>,
    empty: Text,
    owned: bool,
    split: bool,
    split_started: bool,
    scan: SplitScan,
    owning: Option<usize>,
    stale: bool,
    joining: Option<RecordJoin>,
    fs: Text,
    paragraph: bool,
}

impl Record {
    fn set(&mut self, text: Text, fs: Text, paragraph: bool) {
        self.text = text;
        self.selected = None;
        self.view = None;
        self.fs = fs;
        self.paragraph = paragraph;
        self.split = false;
        self.split_started = false;
        self.owning = None;
        self.owned = false;
        self.stale = false;
        self.joining = None;
    }

    fn prepare_split(&mut self, regexes: &mut Regexes, work: &mut u64) -> Result<bool, Vec<u8>> {
        self.prepare_split_to(usize::MAX, regexes, work)
    }

    /// Split the record at least as far as field `count`, or to its end:
    /// a field reads the same however far the split went past it, so a
    /// program that reads `$2` never splits the rest.
    fn prepare_split_to(
        &mut self,
        count: usize,
        regexes: &mut Regexes,
        work: &mut u64,
    ) -> Result<bool, Vec<u8>> {
        if self.split || (self.split_started && self.ranges.len() >= count) {
            return Ok(true);
        }
        if !self.split_started {
            while !self.ranges.is_empty() {
                if *work == 0 {
                    return Ok(false);
                }
                self.ranges.pop();
                *work = work.saturating_sub(16);
            }
            self.scan = SplitScan::default();
            self.split_started = true;
        }
        loop {
            if !self.ranges.reserve(1, work) || *work == 0 {
                return Ok(false);
            }
            match self
                .scan
                .next(&self.text, &self.fs, self.paragraph, regexes, work)?
            {
                SearchStep::Paused => return Ok(false),
                SearchStep::Done(Some(range)) => {
                    self.ranges.values.push(range.0..range.1);
                    *work = work.saturating_sub(8);
                    if self.ranges.len() >= count {
                        return Ok(true);
                    }
                }
                SearchStep::Done(None) => {
                    self.split = true;
                    return Ok(true);
                }
            }
        }
    }

    fn nf(&self) -> usize {
        debug_assert!(self.split);
        self.known()
    }

    /// The fields split so far: every field once the split is done, and a
    /// field read past them is past NF.
    fn known(&self) -> usize {
        if self.owned {
            self.fields.len()
        } else {
            self.ranges.len()
        }
    }

    fn prepare_field(&mut self, index: usize, work: &mut u64) -> bool {
        if self.owned
            || self
                .selected
                .as_ref()
                .is_some_and(|(selected, _)| *selected == index)
        {
            return true;
        }
        let view = self
            .view
            .get_or_insert_with(|| View::new(&self.text, self.ranges[index - 1].clone()));
        match view.step(work) {
            SearchStep::Paused => false,
            SearchStep::Done(text) => {
                self.selected = Some((index, text));
                self.view = None;
                true
            }
        }
    }

    /// Field `index`, from 1, after preparation.
    fn field(&self, index: usize) -> &Text {
        if self.owned {
            &self.fields[index - 1]
        } else {
            let (selected, text) = self.selected.as_ref().expect("field prepared");
            assert_eq!(*selected, index);
            text
        }
    }

    /// Field `index`, from 0 and after preparation, where it lives, so a
    /// number prepared on it stays with it; past NF it is empty.
    fn field_text_mut(&mut self, index: i128) -> &mut Text {
        if index == 0 {
            debug_assert!(!self.stale);
            return &mut self.text;
        }
        let index = usize::try_from(index).unwrap_or(usize::MAX);
        if index > self.known() {
            &mut self.empty
        } else if self.owned {
            &mut self.fields.values[index - 1]
        } else {
            let (selected, text) = self.selected.as_mut().expect("field prepared");
            assert_eq!(*selected, index);
            text
        }
    }

    /// Every text the record holds: the record itself, the field selected
    /// for reading and each field once they are rebuilt.
    fn texts_mut(&mut self) -> impl Iterator<Item = &mut Text> {
        std::iter::once(&mut self.text)
            .chain(self.selected.as_mut().map(|(_, text)| text))
            .chain(self.fields.values.iter_mut())
    }

    /// Field `index`, from 0 and after preparation; past NF it is empty.
    fn field_text(&self, index: i128) -> &Text {
        if index == 0 {
            return self.text();
        }
        let index = usize::try_from(index).unwrap_or(usize::MAX);
        if index > self.known() {
            &self.empty
        } else {
            self.field(index)
        }
    }

    fn prepare_owned(&mut self, regexes: &mut Regexes, work: &mut u64) -> Result<bool, Vec<u8>> {
        if !self.prepare_split(regexes, work)? {
            return Ok(false);
        }
        if self.owned {
            return Ok(true);
        }
        if self.owning.is_none() {
            while !self.fields.is_empty() {
                if *work == 0 {
                    return Ok(false);
                }
                self.fields.pop();
                *work = work.saturating_sub(16);
            }
            if !self.fields.reserve(self.ranges.len(), work) {
                return Ok(false);
            }
            self.owning = Some(0);
        }
        let index = self.owning.as_mut().unwrap();
        while *index < self.ranges.len() {
            if *work == 0 {
                return Ok(false);
            }
            let text = match &self.selected {
                Some((selected, text)) if *selected == *index + 1 => text.clone(),
                _ => {
                    let view = self
                        .view
                        .get_or_insert_with(|| View::new(&self.text, self.ranges[*index].clone()));
                    match view.step(work) {
                        SearchStep::Paused => return Ok(false),
                        SearchStep::Done(text) => {
                            self.view = None;
                            text
                        }
                    }
                }
            };
            self.fields.values.push(text);
            *index += 1;
            *work = work.saturating_sub(16);
        }
        self.owning = None;
        self.owned = true;
        Ok(true)
    }

    /// Rebuild the record's text from its fields, joined by OFS, if a field
    /// changed.
    fn prepare_text(&mut self, globals: &[Slot], work: &mut u64) -> Result<bool, Vec<u8>> {
        if !self.stale {
            return Ok(true);
        }
        let ofs: &[u8] = &special(globals, OFS);
        let join = self.joining.get_or_insert_with(RecordJoin::default);
        if join.body.is_none() {
            while join.planned < self.fields.len() {
                if *work == 0 {
                    return Ok(false);
                }
                let len = self.fields[join.planned].len();
                join.length = join.length.saturating_add(len);
                if join.planned > 0 {
                    join.length = join.length.saturating_add(ofs.len());
                }
                if join.length > MAX_HELD {
                    return Err(no_memory());
                }
                join.planned += 1;
                *work = work.saturating_sub(8);
            }
            join.body = Some(Vec::with_capacity(join.length));
        }
        let body = join.body.as_mut().unwrap();
        while join.field < self.fields.len() {
            if *work == 0 {
                return Ok(false);
            }
            let piece = if join.separator {
                ofs
            } else {
                &self.fields[join.field]
            };
            let count =
                (piece.len() - join.offset).min(usize::try_from(*work).unwrap_or(usize::MAX));
            body.extend_from_slice(&piece[join.offset..join.offset + count]);
            join.offset += count;
            *work -= count as u64;
            if join.offset == piece.len() {
                join.offset = 0;
                if join.separator {
                    join.separator = false;
                } else {
                    join.field += 1;
                    join.separator = join.field < self.fields.len();
                }
                *work = work.saturating_sub(1);
            }
        }
        self.text = self.joining.take().unwrap().body.unwrap().into();
        self.stale = false;
        Ok(true)
    }

    fn text(&self) -> &Text {
        debug_assert!(!self.stale);
        &self.text
    }
}

/// The bytes a value adds to its element.
fn weight(value: &Value) -> usize {
    match value {
        Value::Str(text) | Value::Strnum(text) => text.len(),
        _ => 0,
    }
}

/// The arrays, with the bytes each holds and their sum, bounded by the memory room.
#[derive(Default)]
struct Arrays {
    items: Vec<Ordered<Value>>,
    held: Vec<usize>,
    total: usize,
    free: Vec<usize>,
}

impl Arrays {
    fn alloc(&mut self) -> usize {
        self.free.pop().unwrap_or_else(|| {
            self.items.push(Ordered::default());
            self.held.push(0);
            self.items.len() - 1
        })
    }

    fn release(&mut self, id: usize) -> Retired<Value> {
        self.free.push(id);
        self.retire(id)
    }

    fn retire(&mut self, id: usize) -> Retired<Value> {
        self.total -= std::mem::take(&mut self.held[id]);
        self.items[id].retire()
    }

    fn credit(&mut self, id: usize, bytes: usize) {
        self.held[id] -= bytes;
        self.total -= bytes;
    }

    fn entry(&mut self, id: usize, key: &Text) -> &mut Value {
        let Arrays {
            items, held, total, ..
        } = self;
        let mut made = false;
        let value = items[id].entry(key, || {
            made = true;
            Value::Uninit
        });
        if made {
            held[id] += ENTRY + key.len();
            *total += ENTRY + key.len();
        }
        value
    }

    fn insert(&mut self, id: usize, key: impl Into<Text>, value: Value) {
        let key = key.into();
        let made = ENTRY + key.len();
        let mut cost = weight(&value);
        match self.items[id].insert(key, value) {
            Some(old) => self.credit(id, weight(&old)),
            None => cost += made,
        }
        self.held[id] += cost;
        self.total += cost;
    }

    fn remove(&mut self, id: usize, key: &[u8]) {
        if let Some(old) = self.items[id].remove(key) {
            self.credit(id, ENTRY + key.len() + weight(&old));
        }
    }
}

/// A variable's value where it lives, so a number prepared on it stays
/// with it.
fn scalar<'a>(
    globals: &'a mut [Slot],
    locals: &'a mut [Slot],
    frames: &[Frame],
    var: Var,
) -> Option<&'a mut Value> {
    match var {
        Var::Global(index) => globals[index as usize].scalar.as_mut(),
        Var::Local(index) => {
            let base = frames.last().map_or(0, |frame| frame.locals);
            locals[base + index as usize].scalar.as_mut()
        }
        _ => None,
    }
}

fn special(globals: &[Slot], index: u32) -> Cow<'_, [u8]> {
    match &globals[index as usize].scalar {
        Some(value) => value.default_text(),
        None => Cow::Borrowed(&[]),
    }
}

fn num(truth: bool) -> Value {
    Value::Num(if truth { 1.0 } else { 0.0 })
}

/// The fatal line for an input that failed: mawk 1.3.4 names a file operand
/// it could not open, but standard input, typed `-` or not (or read by
/// `getline <` under one of `STDIN_NAMES`), opened already, so only its read
/// failed.
fn input_failure(name: &[u8], detail: &[u8]) -> Vec<u8> {
    if name == b"-" {
        return [b"awk: read error (".as_slice(), detail, b")"].concat();
    }
    [
        b"awk: cannot open \"".as_slice(),
        name,
        b"\" (",
        detail,
        b")",
    ]
    .concat()
}

type Step = Result<(), Vec<u8>>;

enum MatchTarget {
    Test(bool),
    Function,
}

enum WriteTarget {
    Nf(usize),
    Field(usize, Text),
}

struct FieldSplit {
    subject: Text,
    separator: Text,
    scan: SplitScan,
    array: usize,
    retired: Retired<Value>,
    count: usize,
    view: Option<View>,
}

enum SubTarget {
    Var(Var),
    Field(i128),
    Element(usize, Text),
    Invalid,
}

enum OutputTarget {
    Value(Vec<u8>),
    Print(Option<(RedirKind, Text)>),
}

struct FormatTask {
    formatter: Formatter,
    target: OutputTarget,
}

struct OutputTask {
    output: Output,
    target: OutputTarget,
}

struct Scope {
    stack: usize,
    locals: usize,
    iters: usize,
    frames: usize,
    array: Option<Retired<Value>>,
    returned: Option<Value>,
}

struct Snapshot {
    array: usize,
    next: u64,
    keys: Vec<Text>,
}

enum CoerceTarget {
    Stack(usize),
    Push,
    Length,
    Field {
        index: i128,
        returned: Value,
    },
    Sub {
        pattern: Text,
        template: Text,
        global: bool,
        target: SubTarget,
    },
    Operand,
}

struct Coercion {
    text: NumberText,
    target: CoerceTarget,
}

enum Pending {
    Coerce(Box<Coercion>),
    Store {
        var: Var,
        value: Value,
        scan: Option<NumberScan>,
    },
    Compare {
        left: Text,
        right: Text,
        at: usize,
        cmp: Cmp,
    },
    Scope(Scope),
    Retire(Retired<Value>),
    Snapshot(Snapshot),
    Format(Box<FormatTask>),
    Print {
        print: Print,
        target: OutputTarget,
    },
    Output(OutputTask),
    Index(IndexSearch),
    String(StringWork),
    Sub {
        pattern: Text,
        substitution: Substitution,
        target: SubTarget,
    },
    Split(Box<FieldSplit>),
    Write(WriteTarget),
    MatchRecord(usize),
    Match {
        pattern: Text,
        subject: Text,
        target: MatchTarget,
    },
}

struct Retirement {
    globals: std::collections::hash_map::IntoIter<Vec<u8>, u32>,
    array: Option<Retired<Value>>,
    io: super::io::Retirement,
}

/// Which fields an op reads before it runs.
#[derive(Clone, Copy, PartialEq)]
enum Fields {
    None,
    /// Every field: the op reads NF.
    All,
    /// The field the top of the stack names, `$0` being the record.
    Indexed,
}

/// The value an op changes where it lives, whose number is read first.
#[derive(Clone, Copy)]
enum Held {
    None,
    Var(Var),
    /// The field the top of the stack names.
    Field,
    /// The element the top of the stack keys.
    Elem(Arr),
}

/// What `prepare` does before an op runs, read once from the op, so an
/// op that needs nothing costs one look and the rest only what they use.
#[derive(Clone, Copy)]
struct Plan {
    /// Nothing at all.
    plain: bool,
    /// How many values at the top of the stack a numeric read may scan.
    operands: u8,
    /// Those values sit one under the top: a field store's index, under
    /// the value it stores.
    below: bool,
    /// A string among them is read as text (a truth, a comparison), so it
    /// is never scanned.
    text_operands: bool,
    fields: Fields,
    /// The record's text, rebuilt if a field changed.
    record: bool,
    /// The values, counted down from the top, whose number becomes text.
    coerce: [Option<u32>; 3],
    /// A comparison, whose operands become text unless both are numbers.
    compare: bool,
    /// Either of the two above.
    coerces: bool,
    held: Held,
}

impl Plan {
    fn of(op: Op) -> Plan {
        let operands = match op {
            Op::Arith(_) | Op::ArithAssign(_) | Op::Atan2 | Op::Compare(_) | Op::Substr(true) => 2,
            Op::LoadField
            | Op::StoreField
            | Op::IncDecField(..)
            | Op::SubField(_)
            | Op::Neg
            | Op::ToNum
            | Op::Not
            | Op::Truth
            | Op::JumpIfFalse(_)
            | Op::RangeEnd(..)
            | Op::RangeStart(..)
            | Op::Math(_)
            | Op::Exit(true)
            | Op::Srand(true)
            | Op::Substr(false)
            | Op::Store(Var::Nf | Var::Nr | Var::Fnr)
            | Op::ArithAssignVar(..) => 1,
            _ => 0,
        };
        let text_operands = matches!(
            op,
            Op::Not
                | Op::Truth
                | Op::JumpIfFalse(_)
                | Op::RangeEnd(..)
                | Op::RangeStart(..)
                | Op::Compare(_)
        );
        let fields = match op {
            Op::Load(Var::Nf)
            | Op::IncDec(Var::Nf, ..)
            | Op::ArithAssignVar(Var::Nf, _)
            | Op::LengthVar(Var::Nf)
            | Op::Arg(Var::Nf)
            | Op::SubVar(Var::Nf, _) => Fields::All,
            Op::LoadField | Op::IncDecField(..) | Op::SubField(_) => Fields::Indexed,
            _ => Fields::None,
        };
        let record = matches!(op, Op::MatchRecord(_) | Op::LengthRecord);
        let below_top = |count: u32| count.checked_sub(1);
        let coerce = match op {
            Op::LoadElem(_)
            | Op::IncDecElem(..)
            | Op::In(_)
            | Op::Delete(_)
            | Op::Case(_)
            | Op::Length
            | Op::Close
            | Op::Fflush(true)
            | Op::System
            | Op::Getline(GetlineKind::File | GetlineKind::Command, _) => [Some(0), None, None],
            Op::StoreElem(_) => [Some(1), None, None],
            Op::Concat
            | Op::Match(_)
            | Op::MatchFn
            | Op::Index
            | Op::Split(_, true)
            | Op::SubVar(..) => [Some(0), Some(1), None],
            Op::SubField(_) | Op::SubValue(_) => [Some(1), Some(2), None],
            Op::SubElem(..) => [Some(0), Some(1), Some(2)],
            Op::Split(_, false) => [Some(0), None, None],
            Op::Substr(length) => [Some(1 + u32::from(length)), None, None],
            Op::Sprintf(count) => [below_top(count), None, None],
            Op::Print(formatted, count, redirect) => [
                redirect.map(|_| 0),
                if formatted {
                    below_top(count.saturating_add(u32::from(redirect.is_some())))
                } else {
                    None
                },
                None,
            ],
            _ => [None; 3],
        };
        let compare = matches!(op, Op::Compare(_));
        let held = match op {
            Op::IncDec(var, ..) | Op::ArithAssignVar(var, _) => Held::Var(var),
            Op::NextMain | Op::EnterMain | Op::Getline(GetlineKind::Plain, _) => {
                Held::Var(Var::Global(ARGC))
            }
            Op::IncDecField(..) => Held::Field,
            Op::IncDecElem(arr, ..) => Held::Elem(arr),
            _ => Held::None,
        };
        Plan {
            plain: operands == 0
                && fields == Fields::None
                && !record
                && coerce == [None; 3]
                && !compare
                && matches!(held, Held::None),
            operands,
            below: matches!(op, Op::StoreField),
            text_operands,
            fields,
            record,
            coerce,
            compare,
            coerces: compare || coerce != [None; 3],
            held,
        }
    }
}

pub(super) struct Machine {
    code: Code,
    /// What `prepare` does before each op, by the op's place.
    plans: Vec<Plan>,
    pending: Option<Pending>,
    retirement: Option<Retirement>,
    number: Option<NumberScan>,
    /// The elements whose copies may be on the stack, by stack slot, array
    /// and key: the elements a finished scan gives its number back to.
    loaded: Vec<(usize, usize, Text)>,
    pc: usize,
    stage: u8,
    stack: Vec<Value>,
    frames: Vec<Frame>,
    locals: Vec<Slot>,
    iters: Vec<Iter>,
    globals: Vec<Slot>,
    arrays: Arrays,
    phase: Phase,
    record: Record,
    nr: f64,
    fnr: f64,
    ranges: Vec<bool>,
    regexes: Regexes,
    rand_state: u32,
    seed: i128,
    exit_code: i128,
    arg_index: usize,
    read_operand: bool,
    main_name: Vec<u8>,
    operand: Option<Text>,
    scratch: f64,
    /// What one `print` leaves for the next: its emptied argument list,
    /// its emptied output and the bytes it copied out through.
    print_args: Vec<Value>,
    print_output: Output,
    print_bytes: Vec<u8>,
    /// The bytes the arrays may hold, and the longest a concatenation may reach.
    room: usize,
    pub(super) status: i32,
    pub(super) done: bool,
    pub(super) io: Io,
}

pub(super) struct Setup {
    pub(super) memory: Option<u64>,
    pub(super) operands: Vec<Vec<u8>>,
    pub(super) assignments: Vec<(Vec<u8>, Vec<u8>)>,
    pub(super) fs: Option<Vec<u8>>,
    pub(super) environ: Vec<(Vec<u8>, Vec<u8>)>,
}

impl Machine {
    pub(super) fn new(code: Code, setup: Setup) -> Machine {
        let mut machine = Machine {
            globals: (0..code.global_count).map(|_| Slot::default()).collect(),
            ranges: vec![false; code.ranges],
            plans: code.ops.iter().map(|&op| Plan::of(op)).collect(),
            code,
            pending: None,
            retirement: None,
            number: None,
            loaded: Vec::new(),
            pc: 0,
            stage: 0,
            stack: Vec::new(),
            frames: Vec::new(),
            locals: Vec::new(),
            iters: Vec::new(),
            arrays: Arrays::default(),
            phase: Phase::Begin,
            record: Record::default(),
            nr: 0.0,
            fnr: 0.0,
            regexes: Regexes::default(),
            rand_state: 0,
            seed: 0,
            exit_code: 0,
            arg_index: 0,
            read_operand: false,
            main_name: Vec::new(),
            operand: None,
            scratch: 0.0,
            print_args: Vec::new(),
            print_output: Output::default(),
            print_bytes: Vec::new(),
            room: setup.memory.map_or(usize::MAX, |room| {
                usize::try_from(room).unwrap_or(usize::MAX)
            }),
            status: 0,
            done: false,
            io: Io::default(),
        };
        let defaults: [&[u8]; 10] = [
            b" ", b" ", b"\n", b"\n", b"\x1c", b"%.6g", b"%.6g", b"", b"0", b"-1",
        ];
        for (index, value) in defaults.iter().enumerate() {
            machine.globals[index].scalar = Some(string(value.to_vec()));
        }
        for (name, value) in setup.assignments {
            if let Some(&index) = machine.code.globals.get(&name) {
                machine.globals[index as usize].scalar = Some(strnum(value));
            }
        }
        let argv = machine.array(Arr::Global(ARGV));
        machine
            .arrays
            .insert(argv, b"0".to_vec(), string(b"awk".to_vec()));
        for (position, operand) in setup.operands.iter().enumerate() {
            let key = (position + 1).to_string().into_bytes();
            machine.arrays.insert(argv, key, strnum(operand.clone()));
        }
        machine.globals[ARGC as usize].scalar = Some(Value::Num(setup.operands.len() as f64 + 1.0));
        let environ = machine.array(Arr::Global(ENVIRON));
        for (name, value) in setup.environ {
            machine.arrays.insert(environ, name, strnum(value));
        }
        if let Some(fs) = setup.fs {
            machine.globals[FS as usize].scalar = Some(string(fs));
        }
        machine
    }

    pub(super) fn retire(&mut self, budget: usize) -> bool {
        let mut work = budget as u64;
        let retirement = self.retirement.get_or_insert_with(|| Retirement {
            globals: std::mem::take(&mut self.code.globals).into_iter(),
            array: None,
            io: self.io.retire(),
        });
        if let Some(pending) = &mut self.pending {
            let done = match pending {
                Pending::Format(task) => task.formatter.retire(&mut work),
                Pending::Print { print, .. } => print.retire(&mut work),
                Pending::Output(task) => task.output.retire(&mut work),
                Pending::Split(split) => split.retired.step(&mut work),
                Pending::Retire(array) => array.step(&mut work),
                Pending::Scope(scope) => scope
                    .array
                    .as_mut()
                    .is_none_or(|array| array.step(&mut work)),
                Pending::Snapshot(snapshot) => {
                    while work > 0 && snapshot.keys.pop().is_some() {
                        work = work.saturating_sub(16);
                    }
                    snapshot.keys.is_empty()
                }
                _ => true,
            };
            if !done {
                return false;
            }
            self.pending = None;
        }
        while work > 0 {
            work = work.saturating_sub(16);
            if self.stack.pop().is_some()
                || self.locals.pop().is_some()
                || self.globals.pop().is_some()
                || self.record.fields.pop().is_some()
                || self.record.ranges.pop().is_some()
                || self.code.strings.pop().is_some()
                || self.code.functions.pop().is_some()
                || retirement.globals.next().is_some()
                || self.frames.pop().is_some()
                || self.io.requests.pop_front().is_some()
            {
                continue;
            }
            if let Some(iter) = self.iters.last_mut() {
                if iter.keys.pop().is_none() {
                    self.iters.pop();
                }
                continue;
            }
            if let Some(array) = &mut retirement.array {
                if !array.step(&mut work) {
                    return false;
                }
                retirement.array = None;
            }
            if let Some(mut array) = self.arrays.items.pop() {
                retirement.array = Some(array.retire());
                continue;
            }
            return retirement.io.step(&mut work);
        }
        false
    }

    pub(super) fn reporting(&self) -> bool {
        self.io.reporting()
            || match &self.pending {
                Some(Pending::Format(task)) => task.formatter.failed(),
                Some(Pending::Print { print, .. }) => print.failed(),
                _ => false,
            }
    }

    /// Run up to `budget` steps, stopping early to wait on the host, once
    /// a window of output is ready, or at the end.
    pub(super) fn run(&mut self, budget: usize) {
        if let Some(message) = self.io.fatal.take() {
            self.salvage(message);
        }
        let mut work = budget as u64;
        self.io.report(&mut work);
        while !self.done
            && self.io.idle()
            && work > 0
            && self.io.out.len() < FLUSH
            && self.io.err.len() < FLUSH
        {
            let result = if self.pending.is_some() {
                self.resume(&mut work)
            } else {
                match self.prepare(&mut work) {
                    Ok(false) => break,
                    Err(message) => Err(message),
                    Ok(true) => {
                        if work == 0 {
                            break;
                        }
                        work -= 1;
                        if self.quick() {
                            Ok(())
                        } else {
                            self.step(&mut work)
                        }
                    }
                }
            };
            if let Err(message) = result {
                self.salvage(message);
                return;
            }
            if self.arrays.total > self.room {
                self.salvage(no_memory());
                return;
            }
        }
    }

    fn prepare(&mut self, work: &mut u64) -> Result<bool, Vec<u8>> {
        let plan = self.plans[self.pc];
        if plan.plain {
            return Ok(true);
        }
        if plan.operands > 0 {
            let top = self.stack.len().saturating_sub(usize::from(plan.below));
            for at in (top.saturating_sub(usize::from(plan.operands))..top).rev() {
                let value = &self.stack[at];
                if plan.text_operands && matches!(value, Value::Str(_)) {
                    continue;
                }
                if value.needs_scan() && !self.prepare_operand(at, work) {
                    return Ok(false);
                }
            }
        }
        let index = match plan.fields {
            Fields::Indexed => self.stack.last().map(|value| to_int(value.num())),
            Fields::None | Fields::All => None,
        };
        let split = match (plan.fields, index) {
            (Fields::All, _) => Some(usize::MAX),
            (_, Some(index)) if index > 0 => Some(usize::try_from(index).unwrap_or(usize::MAX)),
            _ => None,
        };
        if let Some(count) = split
            && !self
                .record
                .prepare_split_to(count, &mut self.regexes, work)?
        {
            return Ok(false);
        }
        if (plan.record || index == Some(0)) && !self.record.prepare_text(&self.globals, work)? {
            return Ok(false);
        }
        if let Some(index) = index
            && index > 0
            && index <= self.record.known() as i128
            && !self.record.prepare_field(index as usize, work)
        {
            return Ok(false);
        }
        if plan.coerces {
            let len = self.stack.len();
            let at = |offset: usize| len.checked_sub(offset + 1);
            let positions = if plan.compare && !self.stack.iter().rev().take(2).all(Value::numeric)
            {
                [at(0), at(1), None]
            } else {
                plan.coerce
                    .map(|offset| offset.and_then(|offset| at(offset as usize)))
            };
            for index in positions.into_iter().flatten() {
                if matches!(self.stack.get(index), Some(Value::Num(_))) {
                    let value = std::mem::replace(&mut self.stack[index], Value::Uninit);
                    self.coerce(value, CoerceTarget::Stack(index), work)?;
                    if self.pending.is_some() || *work == 0 {
                        return Ok(false);
                    }
                }
            }
        }
        let var = match plan.held {
            Held::None => return Ok(true),
            Held::Var(var) => var,
            Held::Field => {
                let index = self.stack.last().map_or(0, |value| to_int(value.num()));
                if index < 0 {
                    return Err(format!("awk: trying to access field {index}").into_bytes());
                }
                return Ok(self
                    .record
                    .field_text_mut(index)
                    .prepare_number(&mut self.number, work));
            }
            Held::Elem(arr) => {
                let id = self.array(arr);
                let key = self.top_text();
                return Ok(self.arrays.items[id]
                    .get_mut(&key)
                    .is_none_or(|value| value.prepare_number(&mut self.number, work)));
            }
        };
        Ok(
            scalar(&mut self.globals, &mut self.locals, &self.frames, var)
                .is_none_or(|value| value.prepare_number(&mut self.number, work)),
        )
    }

    fn resume(&mut self, work: &mut u64) -> Step {
        let pending = self.pending.take().unwrap();
        match pending {
            Pending::Coerce(mut task) => match task.text.step(work)? {
                SearchStep::Paused => self.pending = Some(Pending::Coerce(task)),
                SearchStep::Done(text) => self.finish_text(text, task.target)?,
            },
            Pending::Store {
                var,
                mut value,
                mut scan,
            } => {
                if value.prepare_number(&mut scan, work) {
                    self.store(var, value)?;
                } else {
                    self.pending = Some(Pending::Store { var, value, scan });
                }
            }
            Pending::Compare {
                left,
                right,
                mut at,
                cmp,
            } => {
                let end = left.len().min(right.len());
                let count = (end - at).min(*work as usize);
                let order = left[at..at + count].cmp(&right[at..at + count]);
                at += count;
                *work = work.saturating_sub(count as u64);
                if !order.is_eq() {
                    self.stack.push(num(comparison(cmp, order)));
                } else if at == end {
                    self.stack
                        .push(num(comparison(cmp, left.len().cmp(&right.len()))));
                } else {
                    self.pending = Some(Pending::Compare {
                        left,
                        right,
                        at,
                        cmp,
                    });
                }
            }
            Pending::Retire(mut array) => {
                if !array.step(work) {
                    self.pending = Some(Pending::Retire(array));
                }
            }
            Pending::Scope(mut scope) => {
                if self.retire_scope(&mut scope, work) {
                    if let Some(value) = scope.returned {
                        self.stack.push(value);
                    }
                } else {
                    self.pending = Some(Pending::Scope(scope));
                }
            }
            Pending::Snapshot(mut snapshot) => {
                while *work > 0 {
                    *work = work.saturating_sub(16);
                    let Some(key) = self.arrays.items[snapshot.array].next_key(&mut snapshot.next)
                    else {
                        self.iters.push(Iter {
                            keys: snapshot.keys,
                            at: 0,
                        });
                        return Ok(());
                    };
                    snapshot.keys.push(key);
                }
                self.pending = Some(Pending::Snapshot(snapshot));
            }
            Pending::Format(mut task) => match task.formatter.step(work)? {
                SearchStep::Paused => self.pending = Some(Pending::Format(task)),
                SearchStep::Done(output) => {
                    if let OutputTarget::Value(bytes) = &mut task.target {
                        *bytes = Vec::with_capacity(output.len());
                    }
                    self.pending = Some(Pending::Output(OutputTask {
                        output,
                        target: task.target,
                    }));
                }
            },
            Pending::Print {
                mut print,
                mut target,
            } => match print.step(work)? {
                SearchStep::Paused => self.pending = Some(Pending::Print { print, target }),
                SearchStep::Done(output) => {
                    if let OutputTarget::Value(bytes) = &mut target {
                        *bytes = Vec::with_capacity(output.len());
                    }
                    let args = print.take_args();
                    if args.capacity() <= SPARE_ARGS {
                        self.print_args = args;
                    }
                    self.pending = Some(Pending::Output(OutputTask { output, target }));
                }
            },
            Pending::Output(mut task) => {
                let done = match &mut task.target {
                    OutputTarget::Value(bytes) => task.output.copy(bytes, work),
                    OutputTarget::Print(target) => {
                        let mut bytes = std::mem::take(&mut self.print_bytes);
                        bytes.clear();
                        let done = task.output.copy(&mut bytes, work);
                        self.emit(&bytes, target.as_ref());
                        if bytes.capacity() <= KEPT {
                            self.print_bytes = bytes;
                        }
                        done
                    }
                };
                if done {
                    if let OutputTarget::Value(bytes) = task.target {
                        self.stack.push(string(bytes));
                    }
                    if let Some(output) = task.output.spare() {
                        self.print_output = output;
                    }
                } else {
                    self.pending = Some(Pending::Output(task));
                }
            }
            Pending::Index(mut search) => match search.step(work) {
                SearchStep::Paused => self.pending = Some(Pending::Index(search)),
                SearchStep::Done(index) => self.stack.push(Value::Num(index as f64)),
            },
            Pending::String(mut text) => match text.step(work) {
                SearchStep::Paused => self.pending = Some(Pending::String(text)),
                SearchStep::Done(text) => self.stack.push(string(text)),
            },
            Pending::Sub {
                pattern,
                mut substitution,
                target,
            } => {
                match substitution
                    .step(self.regexes.get(&pattern)?, work)
                    .map_err(|()| no_memory())?
                {
                    SearchStep::Paused => {
                        self.pending = Some(Pending::Sub {
                            pattern,
                            substitution,
                            target,
                        })
                    }
                    SearchStep::Done((count, result)) => {
                        self.stack.push(Value::Num(count as f64));
                        if count > 0 {
                            match target {
                                SubTarget::Var(var) => self.store(var, string(result))?,
                                SubTarget::Field(index) => self.set_field(index, result.into())?,
                                SubTarget::Element(id, key) => {
                                    self.arrays.insert(id, key, string(result))
                                }
                                SubTarget::Invalid => {
                                    return Err(b"awk: assignment to a non-lvalue".to_vec());
                                }
                            }
                        }
                    }
                }
            }
            Pending::Split(mut split) => {
                if !split.retired.step(work) {
                    self.pending = Some(Pending::Split(split));
                    return Ok(());
                }
                loop {
                    if let Some(view) = &mut split.view {
                        match view.step(work) {
                            SearchStep::Paused => {
                                self.pending = Some(Pending::Split(split));
                                return Ok(());
                            }
                            SearchStep::Done(text) => {
                                split.count += 1;
                                self.arrays.insert(
                                    split.array,
                                    split.count.to_string().into_bytes(),
                                    strnum(text),
                                );
                                split.view = None;
                                *work = work.saturating_sub(16);
                            }
                        }
                    }
                    match split.scan.next(
                        &split.subject,
                        &split.separator,
                        false,
                        &mut self.regexes,
                        work,
                    )? {
                        SearchStep::Paused => {
                            self.pending = Some(Pending::Split(split));
                            return Ok(());
                        }
                        SearchStep::Done(None) => {
                            self.stack.push(Value::Num(split.count as f64));
                            break;
                        }
                        SearchStep::Done(Some((start, end))) => {
                            split.view = Some(View::new(&split.subject, start..end));
                        }
                    }
                }
            }
            Pending::Write(target) => {
                let count = match &target {
                    WriteTarget::Nf(count) | WriteTarget::Field(count, _) => *count,
                };
                if !self.record.prepare_owned(&mut self.regexes, work)? {
                    self.pending = Some(Pending::Write(target));
                    return Ok(());
                }
                if !self
                    .record
                    .fields
                    .reserve(count.saturating_sub(self.record.fields.len()), work)
                {
                    self.pending = Some(Pending::Write(target));
                    return Ok(());
                }
                while self.record.fields.len() < count {
                    if *work == 0 {
                        self.pending = Some(Pending::Write(target));
                        return Ok(());
                    }
                    self.record.fields.values.push(Text::default());
                    *work = work.saturating_sub(16);
                }
                match target {
                    WriteTarget::Nf(count) => {
                        while self.record.fields.len() > count {
                            if *work == 0 {
                                self.pending = Some(Pending::Write(WriteTarget::Nf(count)));
                                return Ok(());
                            }
                            self.record.fields.pop();
                            *work = work.saturating_sub(16);
                        }
                    }
                    WriteTarget::Field(index, text) => self.record.fields[index - 1] = text,
                }
                self.record.stale = true;
            }
            Pending::MatchRecord(at) => {
                let regex = self.regexes.get(&self.code.strings[at])?;
                match regex.test(&self.record.text, work) {
                    SearchStep::Paused => self.pending = Some(Pending::MatchRecord(at)),
                    SearchStep::Done(found) => self.stack.push(num(found)),
                }
            }
            Pending::Match {
                pattern,
                subject,
                target: MatchTarget::Test(negated),
            } => {
                let regex = self.regexes.get(&pattern)?;
                match regex.test(&subject, work) {
                    SearchStep::Paused => {
                        self.pending = Some(Pending::Match {
                            pattern,
                            subject,
                            target: MatchTarget::Test(negated),
                        })
                    }
                    SearchStep::Done(found) => self.stack.push(num(found != negated)),
                }
            }
            Pending::Match {
                pattern,
                subject,
                target: MatchTarget::Function,
            } => {
                let regex = self.regexes.get(&pattern)?;
                match regex.find(&subject, 0, work) {
                    SearchStep::Paused => {
                        self.pending = Some(Pending::Match {
                            pattern,
                            subject,
                            target: MatchTarget::Function,
                        })
                    }
                    SearchStep::Done(found) => {
                        let (start, length) = found.map_or((0.0, -1.0), |(from, to)| {
                            (from as f64 + 1.0, (to - from) as f64)
                        });
                        self.globals[RSTART as usize].scalar = Some(Value::Num(start));
                        self.globals[RLENGTH as usize].scalar = Some(Value::Num(length));
                        self.stack.push(Value::Num(start));
                    }
                }
            }
        }
        Ok(())
    }

    /// End the run on a fatal error: what was printed stays, and files
    /// are written out, but no pipe's command runs (mawk's exit flushes
    /// its buffers and nothing else).
    fn salvage(&mut self, mut message: Vec<u8>) {
        if message.starts_with(COMPILE_FAILED) {
            message = self.run_time_error(&message);
        }
        self.io.requests.clear();
        self.io.diagnose(message);
        self.status = 2;
        self.io.salvaging = true;
        self.io.send_files();
        if !self.io.files_out.is_empty() {
            self.io.push(Request::Flush { path: None });
        }
        self.io.release();
        self.done = true;
    }

    /// mawk 1.3.4's report of an error the run met: the error, then the
    /// file and the record counts it stood at.
    fn run_time_error(&self, error: &[u8]) -> Vec<u8> {
        [
            b"awk: run time error: ".as_slice(),
            error,
            b"\n\tFILENAME=\"",
            &self.special_text(FILENAME),
            b"\" FNR=",
            &default_number(self.fnr),
            b" NR=",
            &default_number(self.nr),
        ]
        .concat()
    }

    fn wait(&mut self, stage: u8) -> Step {
        self.stage = stage;
        self.pc -= 1;
        Ok(())
    }

    fn coerce(&mut self, value: Value, target: CoerceTarget, work: &mut u64) -> Step {
        if let Value::Num(value) = value {
            let mut text = NumberText::new(value, self.special_text(CONVFMT));
            match text.step(work)? {
                SearchStep::Paused => {
                    self.pending = Some(Pending::Coerce(Box::new(Coercion { text, target })))
                }
                SearchStep::Done(text) => self.finish_text(text, target)?,
            }
        } else {
            self.finish_text(value.into_text(), target)?;
        }
        Ok(())
    }

    fn finish_text(&mut self, text: Text, target: CoerceTarget) -> Step {
        match target {
            CoerceTarget::Stack(index) => self.stack[index] = string(text),
            CoerceTarget::Push => self.stack.push(string(text)),
            CoerceTarget::Length => self.stack.push(Value::Num(text.len() as f64)),
            CoerceTarget::Field { index, returned } => {
                self.set_field(index, text)?;
                self.stack.push(returned);
            }
            CoerceTarget::Sub {
                pattern,
                template,
                global,
                target,
            } => {
                self.regexes.get(&pattern)?;
                self.pending = Some(Pending::Sub {
                    pattern,
                    substitution: Substitution::new(text, template, global),
                    target,
                });
            }
            CoerceTarget::Operand => self.operand = Some(text),
        }
        Ok(())
    }

    fn special_text(&self, index: u32) -> Text {
        match self.globals[index as usize]
            .scalar
            .clone()
            .unwrap_or(Value::Uninit)
        {
            Value::Num(value) => default_number(value).into(),
            other => other.into_text(),
        }
    }

    fn pop(&mut self) -> Value {
        self.stack.pop().unwrap_or(Value::Uninit)
    }

    fn pop_text(&mut self) -> Text {
        let value = self.pop();
        value.into_text()
    }

    fn top_text(&self) -> Text {
        self.stack
            .last()
            .cloned()
            .unwrap_or(Value::Uninit)
            .into_text()
    }

    fn slot(&mut self, var: Var) -> Option<&mut Slot> {
        match var {
            Var::Global(index) => Some(&mut self.globals[index as usize]),
            Var::Local(index) => {
                let base = self.frames.last().map_or(0, |frame| frame.locals);
                Some(&mut self.locals[base + index as usize])
            }
            _ => None,
        }
    }

    fn load(&mut self, var: Var) -> Result<Value, Vec<u8>> {
        Ok(match var {
            Var::Nf => Value::Num(self.record.nf() as f64),
            Var::Nr => Value::Num(self.nr),
            Var::Fnr => Value::Num(self.fnr),
            _ => self
                .slot(var)
                .and_then(|slot| slot.scalar.clone())
                .unwrap_or(Value::Uninit),
        })
    }

    fn store(&mut self, var: Var, mut value: Value) -> Step {
        if matches!(var, Var::Nf | Var::Nr | Var::Fnr) {
            let mut scan = None;
            if !value.prepare_number(&mut scan, &mut 0) {
                self.pending = Some(Pending::Store { var, value, scan });
                return Ok(());
            }
        }
        match var {
            Var::Nf => {
                let count = usize::try_from(to_int(value.num()).max(0)).unwrap_or(usize::MAX);
                if count > MAX_FIELDS {
                    return Err(no_memory());
                }
                self.pending = Some(Pending::Write(WriteTarget::Nf(count)));
            }
            Var::Nr => self.nr = to_int(value.num()) as f64,
            Var::Fnr => self.fnr = to_int(value.num()) as f64,
            _ => {
                if let Some(slot) = self.slot(var) {
                    slot.scalar = Some(value);
                }
                // mawk compiles a separator as it is set, so a bad one
                // fails there, read or not; one byte is literal.
                if let Var::Global(index @ (FS | RS)) = var {
                    let separator = self.special_text(index);
                    if separator.len() > 1 {
                        self.regexes.get(&separator)?;
                    }
                }
            }
        }
        Ok(())
    }

    fn array(&mut self, arr: Arr) -> usize {
        let arrays = &mut self.arrays;
        match arr {
            Arr::Global(index) => *self.globals[index as usize]
                .array
                .get_or_insert_with(|| arrays.alloc()),
            Arr::Local(index) => {
                let frame = self.frames.last_mut();
                let base = frame.as_ref().map_or(0, |frame| frame.locals);
                let slot = &mut self.locals[base + index as usize];
                *slot.array.get_or_insert_with(|| {
                    let id = arrays.alloc();
                    if let Some(frame) = frame {
                        frame.arrays.push(id);
                    }
                    id
                })
            }
        }
    }

    fn set_record(&mut self, text: Text) {
        let fs = self.special_text(FS);
        let paragraph = special(&self.globals, RS).is_empty();
        self.record.set(text, fs, paragraph);
    }

    /// Scan operand `at`'s number within `work`, then give the result to
    /// every place that holds the same text, so the value it was read
    /// from keeps what one scan found and a later read scans nothing.
    #[cold]
    #[inline(never)]
    fn prepare_operand(&mut self, at: usize, work: &mut u64) -> bool {
        if !self.stack[at].prepare_number(&mut self.number, work) {
            return false;
        }
        if let Some(prepared) = self.stack[at].text().cloned() {
            self.share_number(&prepared);
        }
        true
    }

    /// Put `prepared` in place of every unprepared text sharing its bytes:
    /// on the stack, in the scalars, in the record, among the string
    /// constants and in each element whose copy may be on the stack.
    fn share_number(&mut self, prepared: &Text) {
        let adopt = |text: &mut Text| {
            if text.same_place(prepared) && text.needs_scan() {
                *text = prepared.clone();
            }
        };
        let slots = self.globals.iter_mut().chain(self.locals.iter_mut());
        let scalars = slots.filter_map(|slot| slot.scalar.as_mut());
        for value in self.stack.iter_mut().chain(scalars) {
            if let Some(text) = value.text_mut() {
                adopt(text);
            }
        }
        self.record.texts_mut().for_each(adopt);
        self.code.strings.iter_mut().for_each(adopt);
        for (_, id, key) in &self.loaded {
            let element = self
                .arrays
                .items
                .get_mut(*id)
                .and_then(|items| items.get_mut(key));
            if let Some(text) = element.and_then(Value::text_mut) {
                adopt(text);
            }
        }
    }

    fn get_field(&mut self, index: i128) -> Result<Value, Vec<u8>> {
        if index < 0 {
            return Err(format!("awk: trying to access field {index}").into_bytes());
        }
        Ok(strnum(self.record.field_text(index).clone()))
    }

    fn set_field(&mut self, index: i128, text: Text) -> Step {
        if index == 0 {
            self.set_record(text);
            return Ok(());
        }
        if index < 0 {
            return Err(format!("awk: trying to access field {index}").into_bytes());
        }
        let index = usize::try_from(index).unwrap_or(usize::MAX);
        if index > MAX_FIELDS {
            return Err(no_memory());
        }
        self.pending = Some(Pending::Write(WriteTarget::Field(index, text)));
        Ok(())
    }

    fn record_text(&mut self) -> Result<&[u8], Vec<u8>> {
        Ok(self.record.text())
    }

    fn retire_scope(&mut self, scope: &mut Scope, work: &mut u64) -> bool {
        while *work > 0 {
            if let Some(array) = &mut scope.array {
                if !array.step(work) {
                    return false;
                }
                scope.array = None;
                continue;
            }
            *work = work.saturating_sub(16);
            if self.stack.len() > scope.stack {
                self.stack.pop();
            } else if self.locals.len() > scope.locals {
                self.locals.pop();
            } else if self.iters.len() > scope.iters {
                if self.iters.last_mut().unwrap().keys.pop().is_none() {
                    self.iters.pop();
                }
            } else if self.frames.len() > scope.frames {
                if let Some(id) = self.frames.last_mut().unwrap().arrays.pop() {
                    scope.array = Some(self.arrays.release(id));
                } else {
                    self.frames.pop();
                }
            } else {
                return true;
            }
        }
        false
    }

    /// Unwind every call and loop, as `next` and `exit` do.
    fn unwind(&mut self) {
        self.pending = Some(Pending::Scope(Scope {
            stack: 0,
            locals: 0,
            iters: 0,
            frames: 0,
            array: None,
            returned: None,
        }));
        self.stage = 0;
    }

    /// Run the op at `pc` when it is one that cannot fail, wait or spend
    /// more than its one step, and say whether it ran. Most of a short
    /// program's ops are these, and they skip the frame `step` sets up for
    /// every other; an arithmetic error is left to `step` to report.
    #[inline]
    fn quick(&mut self) -> bool {
        let len = self.stack.len();
        match self.code.ops[self.pc] {
            Op::Num(value) => self.stack.push(Value::Num(value)),
            Op::Str(at) => {
                let text = self.code.strings[at as usize].clone();
                self.stack.push(string(text));
            }
            Op::Uninit => self.stack.push(Value::Uninit),
            Op::Load(var @ (Var::Global(_) | Var::Local(_))) => {
                let value = self
                    .slot(var)
                    .and_then(|slot| slot.scalar.clone())
                    .unwrap_or(Value::Uninit);
                self.stack.push(value);
            }
            Op::Load(Var::Nr) => self.stack.push(Value::Num(self.nr)),
            Op::Load(Var::Fnr) => self.stack.push(Value::Num(self.fnr)),
            Op::Store(var @ (Var::Global(_) | Var::Local(_)))
                if len > 0 && !matches!(var, Var::Global(FS | RS)) =>
            {
                let value = self.stack[len - 1].clone();
                if let Some(slot) = self.slot(var) {
                    slot.scalar = Some(value);
                }
            }
            Op::IncDec(var @ (Var::Global(_) | Var::Local(_)), delta, pre) => {
                let Some(slot) = self.slot(var) else {
                    return false;
                };
                let current = slot.scalar.as_ref().map_or(0.0, Value::num);
                slot.scalar = Some(Value::Num(current + delta));
                self.stack
                    .push(Value::Num(if pre { current + delta } else { current }));
            }
            Op::ArithAssignVar(var @ (Var::Global(_) | Var::Local(_)), sym) if len > 0 => {
                let rhs = self.stack[len - 1].num();
                let Some(slot) = self.slot(var) else {
                    return false;
                };
                let lhs = slot.scalar.as_ref().map_or(0.0, Value::num);
                let Ok(value) = arith(sym, lhs, rhs, true) else {
                    return false;
                };
                slot.scalar = Some(Value::Num(value));
                self.stack[len - 1] = Value::Num(value);
            }
            Op::Pop => {
                self.stack.pop();
            }
            Op::Dup => {
                let top = self.stack.last().cloned().unwrap_or(Value::Uninit);
                self.stack.push(top);
            }
            Op::Swap if len >= 2 => self.stack.swap(len - 1, len - 2),
            Op::Jump(to) => {
                self.pc = to as usize;
                return true;
            }
            Op::JumpIfFalse(to) => {
                if !self.pop().truth() {
                    self.pc = to as usize;
                    return true;
                }
            }
            Op::Truth => {
                let value = self.pop().truth();
                self.stack.push(num(value));
            }
            Op::Not => {
                let value = self.pop().truth();
                self.stack.push(num(!value));
            }
            Op::Compare(cmp)
                if len >= 2 && self.stack[len - 2].numeric() && self.stack[len - 1].numeric() =>
            {
                let right = self.pop().num();
                let left = self.pop().num();
                self.stack
                    .push(num(comparison(cmp, compare_numbers(left, right))));
            }
            op @ (Op::Arith(sym) | Op::ArithAssign(sym)) if len >= 2 => {
                let assign = matches!(op, Op::ArithAssign(_));
                let Ok(value) = arith(
                    sym,
                    self.stack[len - 2].num(),
                    self.stack[len - 1].num(),
                    assign,
                ) else {
                    return false;
                };
                self.stack.truncate(len - 2);
                self.stack.push(Value::Num(value));
            }
            Op::LengthRecord => {
                let len = self.record.text().len();
                self.stack.push(Value::Num(len as f64));
            }
            // A run that may stop early ends its records in `step`.
            Op::RecordDone if self.code.stop_after.is_none() => {
                self.io.settle();
                self.pc = self.code.main_pc;
                return true;
            }
            _ => return false,
        }
        self.pc += 1;
        true
    }

    fn step(&mut self, work: &mut u64) -> Step {
        let op = self.code.ops[self.pc];
        self.pc += 1;
        match op {
            Op::Num(value) => self.stack.push(Value::Num(value)),
            Op::Str(at) => {
                let text = self.code.strings[at as usize].clone();
                self.stack.push(string(text));
            }
            Op::Uninit => self.stack.push(Value::Uninit),
            Op::MatchRecord(at) => {
                self.record_text()?;
                let regex = self.regexes.get(&self.code.strings[at as usize])?;
                match regex.test(&self.record.text, work) {
                    SearchStep::Paused => self.pending = Some(Pending::MatchRecord(at as usize)),
                    SearchStep::Done(found) => self.stack.push(num(found)),
                }
            }
            Op::Load(var) => {
                let value = self.load(var)?;
                self.stack.push(value);
            }
            Op::Store(var) => {
                let value = self.pop();
                self.store(var, value.clone())?;
                self.stack.push(value);
            }
            Op::ArithAssignVar(var, sym) => {
                let rhs = self.pop().num();
                let lhs = self.load(var)?.num();
                let value = arith(sym, lhs, rhs, true)?;
                self.store(var, Value::Num(value))?;
                self.stack.push(Value::Num(value));
            }
            Op::IncDec(var, delta, pre) => {
                let current = self.load(var)?.num();
                self.store(var, Value::Num(current + delta))?;
                self.stack
                    .push(Value::Num(if pre { current + delta } else { current }));
            }
            Op::LoadField => {
                let index = to_int(self.pop().num());
                let value = self.get_field(index)?;
                self.stack.push(value);
            }
            Op::StoreField => {
                let value = self.pop();
                let index = to_int(self.pop().num());
                self.coerce(
                    value.clone(),
                    CoerceTarget::Field {
                        index,
                        returned: value,
                    },
                    work,
                )?;
            }
            Op::IncDecField(delta, pre) => {
                let index = to_int(self.pop().num());
                let current = self.get_field(index)?.num();
                self.coerce(
                    Value::Num(current + delta),
                    CoerceTarget::Field {
                        index,
                        returned: Value::Num(if pre { current + delta } else { current }),
                    },
                    work,
                )?;
            }
            Op::Key(1) => {
                let part = self.pop();
                self.coerce(part, CoerceTarget::Push, work)?;
            }
            Op::Key(count) => {
                let mut parts = std::mem::take(&mut self.print_args);
                let base = self.stack.len() - count as usize;
                parts.extend(self.stack.drain(base..));
                self.pending = Some(Pending::Print {
                    print: Print::new(
                        parts,
                        self.special_text(CONVFMT),
                        self.special_text(SUBSEP),
                        Text::default(),
                        std::mem::take(&mut self.print_output),
                    ),
                    target: OutputTarget::Value(Vec::new()),
                });
            }
            Op::LoadElem(arr) => {
                let key = self.pop_text();
                let id = self.array(arr);
                let value = self.arrays.entry(id, &key).clone();
                let at = self.stack.len();
                self.stack.push(value);
                while self.loaded.last().is_some_and(|(slot, ..)| *slot >= at) {
                    self.loaded.pop();
                }
                self.loaded.push((at, id, key));
            }
            Op::StoreElem(arr) => {
                let value = self.pop();
                let key = self.pop_text();
                let id = self.array(arr);
                self.arrays.insert(id, key, value.clone());
                self.stack.push(value);
            }
            Op::IncDecElem(arr, delta, pre) => {
                let key = self.pop_text();
                let id = self.array(arr);
                let slot = self.arrays.entry(id, &key);
                let current = slot.num();
                let old = std::mem::replace(slot, Value::Num(current + delta));
                self.arrays.credit(id, weight(&old));
                self.stack
                    .push(Value::Num(if pre { current + delta } else { current }));
            }
            Op::In(arr) => {
                let key = self.pop_text();
                let id = self.array(arr);
                let found = self.arrays.items[id].contains(&key);
                self.stack.push(num(found));
            }
            Op::Delete(arr) => {
                let key = self.pop_text();
                let id = self.array(arr);
                self.arrays.remove(id, &key);
            }
            Op::DeleteAll(arr) => {
                let id = self.array(arr);
                self.pending = Some(Pending::Retire(self.arrays.retire(id)));
            }
            Op::Pop => {
                self.stack.pop();
            }
            Op::Dup => {
                let top = self.stack.last().cloned().unwrap_or(Value::Uninit);
                self.stack.push(top);
            }
            Op::Swap => {
                let len = self.stack.len();
                self.stack.swap(len - 1, len - 2);
            }
            Op::Arith(sym) | Op::ArithAssign(sym) => {
                let rhs = self.pop().num();
                let lhs = self.pop().num();
                let value = arith(sym, lhs, rhs, matches!(op, Op::ArithAssign(_)))?;
                self.stack.push(Value::Num(value));
            }
            Op::Neg => {
                let value = self.pop().num();
                self.stack.push(Value::Num(-value));
            }
            Op::ToNum => {
                let value = self.pop().num();
                self.stack.push(Value::Num(value));
            }
            Op::Not => {
                let value = self.pop().truth();
                self.stack.push(num(!value));
            }
            Op::Truth => {
                let value = self.pop().truth();
                self.stack.push(num(value));
            }
            Op::Concat => {
                let right = self.pop_text();
                let left = self.pop_text();
                let len = left.len().saturating_add(right.len());
                if len > MAX_HELD.min(self.room) {
                    return Err(no_memory());
                }
                self.pending = Some(Pending::String(StringWork::Join {
                    left,
                    right,
                    at: 0,
                    out: Vec::with_capacity(len),
                }));
            }
            Op::Compare(cmp) => {
                let right = self.pop();
                let left = self.pop();
                if left.numeric() && right.numeric() {
                    self.stack.push(num(comparison(
                        cmp,
                        compare_numbers(left.num(), right.num()),
                    )));
                } else {
                    self.pending = Some(Pending::Compare {
                        left: left.into_text(),
                        right: right.into_text(),
                        at: 0,
                        cmp,
                    });
                }
            }
            Op::Match(negated) => {
                let pattern = self.pop_text();
                let subject = self.pop_text();
                self.regexes.get(&pattern)?;
                self.pending = Some(Pending::Match {
                    pattern,
                    subject,
                    target: MatchTarget::Test(negated),
                });
            }
            Op::Jump(to) => self.pc = to as usize,
            Op::JumpIfFalse(to) => {
                if !self.pop().truth() {
                    self.pc = to as usize;
                }
            }
            Op::JumpIfUninit(to) => {
                if matches!(self.stack.last(), Some(Value::Uninit)) {
                    self.pc = to as usize;
                }
            }
            Op::Arg(var) => self.arg(var)?,
            Op::Call(function, count) => self.call(function, count as usize)?,
            Op::Return => {
                let value = self.pop();
                let frame = self.frames.last().expect("a return runs in a call");
                self.pending = Some(Pending::Scope(Scope {
                    stack: frame.stack,
                    locals: frame.locals,
                    iters: frame.iters,
                    frames: self.frames.len() - 1,
                    array: None,
                    returned: Some(value),
                }));
                self.pc = frame.ret;
            }
            Op::Fatal(at) => return Err(self.code.strings[at as usize].to_vec()),
            Op::Print(formatted, count, redirect) => {
                return self.print(formatted, count as usize, redirect, work);
            }
            Op::Getline(kind, target) => return self.getline(kind, target, work),
            Op::ForIn(arr) => {
                let id = self.array(arr);
                self.pending = Some(Pending::Snapshot(Snapshot {
                    array: id,
                    next: 0,
                    keys: Vec::with_capacity(self.arrays.items[id].len()),
                }));
            }
            Op::ForInNext(var, exit) => {
                let iter = self.iters.last_mut().expect("a loop is open");
                match iter.keys.get(iter.at) {
                    Some(key) => {
                        let key = key.clone();
                        iter.at += 1;
                        self.store(var, strnum(key))?;
                    }
                    None => self.pc = exit as usize,
                }
            }
            Op::ForInEnd => {
                self.pending = Some(Pending::Scope(Scope {
                    stack: self.stack.len(),
                    locals: self.locals.len(),
                    iters: self.iters.len() - 1,
                    frames: self.frames.len(),
                    array: None,
                    returned: None,
                }));
            }
            Op::Next | Op::NextFile => {
                let edge = match self.phase {
                    Phase::Main => None,
                    Phase::Begin => Some("BEGIN"),
                    Phase::End => Some("END"),
                };
                if let Some(edge) = edge {
                    return Err(format!("awk: next used in a {edge} action").into_bytes());
                }
                self.unwind();
                if op == Op::NextFile {
                    self.skip_file();
                }
                self.pc = self.code.record_done_pc;
            }
            Op::Exit(has_value) => {
                if has_value {
                    self.exit_code = to_int(self.pop().num());
                }
                self.status = (self.exit_code & 0xFF) as i32;
                self.unwind();
                match self.phase {
                    Phase::Begin => {
                        self.io.settle();
                        self.phase = Phase::End;
                        self.pc = self.code.end_pc;
                    }
                    Phase::Main => {
                        self.phase = Phase::End;
                        self.pc = self.code.end_pc;
                    }
                    Phase::End => self.pc = self.code.finish_pc,
                }
            }
            Op::RangeOff(index, to) => {
                if !self.ranges[index as usize] {
                    self.pc = to as usize;
                }
            }
            Op::RangeEnd(index) => {
                if self.pop().truth() {
                    self.ranges[index as usize] = false;
                }
            }
            Op::RangeStart(index) => {
                let end = self.pop().truth();
                self.ranges[index as usize] = !end;
            }
            Op::Math(math) => {
                let value = self.pop().num();
                let result = match math {
                    Math::Sin => value.sin(),
                    Math::Cos => value.cos(),
                    Math::Exp => value.exp(),
                    Math::Sqrt => value.sqrt(),
                    Math::Log => value.ln(),
                    Math::Int if value.is_finite() => value.trunc(),
                    Math::Int => value,
                };
                self.stack.push(Value::Num(result));
            }
            Op::Atan2 => {
                let right = self.pop().num();
                let left = self.pop().num();
                self.stack.push(Value::Num(left.atan2(right)));
            }
            Op::Rand => {
                let drawn = self.random();
                self.stack.push(Value::Num(drawn));
            }
            Op::Srand(has_seed) => {
                let previous = self.seed;
                self.seed = if has_seed {
                    to_int(self.pop().num())
                } else {
                    0
                };
                self.rand_state = (self.seed & 0xFFFF_FFFF) as u32;
                self.stack.push(Value::Num(previous as f64));
            }
            Op::Index => {
                let needle = self.pop_text();
                let haystack = self.pop_text();
                self.pending = Some(Pending::Index(IndexSearch::new(haystack, needle)));
            }
            Op::Substr(has_length) => {
                let length = has_length.then(|| self.pop().num());
                let start = self.pop().num();
                let subject = self.pop_text();
                let (at, end) = substr(subject.len(), start, length);
                let out = Vec::with_capacity(end - at);
                self.pending = Some(Pending::String(StringWork::Copy {
                    subject,
                    at,
                    end,
                    out,
                }));
            }
            Op::Case(upper) => {
                let subject = self.pop_text();
                self.pending = Some(Pending::String(StringWork::Case {
                    out: Vec::with_capacity(subject.len()),
                    subject,
                    upper,
                    at: 0,
                }));
            }
            Op::Sprintf(count) => {
                let mut args = self.stack.split_off(self.stack.len() - count as usize);
                let format = args.remove(0).into_text();
                self.pending = Some(Pending::Format(Box::new(FormatTask {
                    formatter: Formatter::new(format, args, self.special_text(CONVFMT)),
                    target: OutputTarget::Value(Vec::new()),
                })));
            }
            Op::Length => {
                let len = self.pop_text().len();
                self.stack.push(Value::Num(len as f64));
            }
            Op::LengthRecord => {
                let len = self.record_text()?.len();
                self.stack.push(Value::Num(len as f64));
            }
            Op::LengthVar(var) => {
                let array = self.slot(var).and_then(|slot| slot.array);
                if let Some(id) = array {
                    self.stack
                        .push(Value::Num(self.arrays.items[id].len() as f64));
                } else {
                    let value = self.load(var)?;
                    self.coerce(value, CoerceTarget::Length, work)?;
                }
            }
            Op::MatchFn => {
                let pattern = self.pop_text();
                let subject = self.pop_text();
                self.regexes.get(&pattern)?;
                self.pending = Some(Pending::Match {
                    pattern,
                    subject,
                    target: MatchTarget::Function,
                });
            }
            Op::SubVar(var, global) => {
                let subject = self.load(var)?;
                self.substitute(subject, global, SubTarget::Var(var), work)?;
            }
            Op::SubField(global) => {
                let index = to_int(self.pop().num());
                let subject = self.get_field(index)?;
                self.substitute(subject, global, SubTarget::Field(index), work)?;
            }
            Op::SubElem(arr, global) => {
                let key = self.pop_text();
                let id = self.array(arr);
                let subject = self.arrays.entry(id, &key).clone();
                self.substitute(subject, global, SubTarget::Element(id, key), work)?;
            }
            Op::SubValue(global) => {
                let subject = self.pop();
                self.substitute(subject, global, SubTarget::Invalid, work)?;
            }
            Op::Split(arr, has_separator) => {
                let separator = if has_separator {
                    self.pop_text()
                } else {
                    self.special_text(FS)
                };
                let subject = self.pop_text();
                let id = self.array(arr);
                let retired = self.arrays.retire(id);
                self.pending = Some(Pending::Split(Box::new(FieldSplit {
                    subject,
                    separator,
                    scan: SplitScan::default(),
                    array: id,
                    retired,
                    count: 0,
                    view: None,
                })));
            }
            Op::Close => return self.close(),
            Op::Fflush(has_name) => return self.fflush(has_name),
            Op::System => return self.system(),
            Op::EnterMain => {
                self.io.settle();
                if self.code.reads_input {
                    self.phase = Phase::Main;
                } else {
                    self.phase = Phase::End;
                    self.pc = self.code.end_pc;
                }
            }
            Op::NextMain => match self.next_main(work)? {
                Some(true) => {}
                Some(false) => {
                    self.phase = Phase::End;
                    self.pc = self.code.end_pc;
                }
                None => return self.wait(0),
            },
            Op::RecordDone => {
                self.io.settle();
                let unread = if self.past_last_print() {
                    self.leaves_unread()
                } else {
                    Some(false)
                };
                match unread {
                    // Nothing past here prints and no operand after this
                    // file waits: awk reads the rest for nothing, so the
                    // input is let go of here, once the host finds it no
                    // named pipe.
                    Some(true) => {
                        self.phase = Phase::End;
                        self.pc = self.code.end_pc;
                    }
                    // That answer comes before another record is read:
                    // this runs again on it.
                    None => return self.wait(0),
                    Some(false) => self.pc = self.code.main_pc,
                }
            }
            Op::Finish => return self.finish(),
        }
        Ok(())
    }

    fn substitute(
        &mut self,
        subject: Value,
        global: bool,
        target: SubTarget,
        work: &mut u64,
    ) -> Step {
        let template = self.pop_text();
        let pattern = self.pop_text();
        self.coerce(
            subject,
            CoerceTarget::Sub {
                pattern,
                template,
                global,
                target,
            },
            work,
        )
    }

    fn random(&mut self) -> f64 {
        self.rand_state = self.rand_state.wrapping_add(0x6D2B_79F5);
        let mut mixed = self.rand_state;
        mixed = (mixed ^ (mixed >> 15)).wrapping_mul(mixed | 1);
        mixed ^= mixed.wrapping_add((mixed ^ (mixed >> 7)).wrapping_mul(mixed | 61));
        f64::from(mixed ^ (mixed >> 14)) / 4_294_967_296.0
    }

    /// A bare name passed to a function: its array when it holds one or
    /// was never assigned (the callee may subscript it), else its value.
    fn arg(&mut self, var: Var) -> Step {
        let array = match self.slot(var) {
            Some(slot) => slot.array.is_some() || slot.scalar.is_none(),
            None => false,
        };
        let value = if array {
            let arr = match var {
                Var::Local(index) => Arr::Local(index),
                Var::Global(index) => Arr::Global(index),
                _ => unreachable!("counters hold no array"),
            };
            Value::Array(self.array(arr))
        } else {
            self.load(var)?
        };
        self.stack.push(value);
        Ok(())
    }

    fn call(&mut self, function: u32, count: usize) -> Step {
        let entry = &self.code.functions[function as usize];
        if self.frames.len() >= MAX_CALL_DEPTH {
            let name = String::from_utf8_lossy(&entry.name);
            return Err(
                format!("awk: function {name} nested deeper than {MAX_CALL_DEPTH} calls")
                    .into_bytes(),
            );
        }
        let (target, params) = (entry.entry, entry.params);
        let args = self.stack.split_off(self.stack.len() - count);
        let locals = self.locals.len();
        for arg in args {
            self.locals.push(match arg {
                Value::Array(id) => Slot {
                    scalar: None,
                    array: Some(id),
                },
                value => Slot {
                    scalar: Some(value),
                    array: None,
                },
            });
        }
        self.locals
            .resize_with(locals + params.max(count), Slot::default);
        self.frames.push(Frame {
            ret: self.pc,
            stack: self.stack.len(),
            locals,
            iters: self.iters.len(),
            arrays: Vec::new(),
        });
        self.pc = target;
        Ok(())
    }

    fn skip_file(&mut self) {
        if let Some(main) = self.io.main.take() {
            if main.live() {
                self.io.push(Request::Close { fd: main.fd });
            }
        }
    }

    fn start_file(&mut self, name: Vec<u8>) {
        self.globals[FILENAME as usize].scalar = Some(string(name.clone()));
        self.main_name = name;
        self.fnr = 0.0;
    }

    /// Advance the main input to the next operand that names a file,
    /// reading ARGV as it stands when each is reached: an emptied or
    /// deleted slot is skipped, a `var=value` one assigned there. With no
    /// file operand the input is stdin, `-` in FILENAME (mawk 1.3.4).
    fn open_operand(&mut self, work: &mut u64) -> Result<bool, Vec<u8>> {
        let argv = self.array(Arr::Global(ARGV));
        loop {
            if *work == 0 {
                return Ok(true);
            }
            let ready = scalar(
                &mut self.globals,
                &mut self.locals,
                &self.frames,
                Var::Global(ARGC),
            )
            .is_none_or(|value| value.prepare_number(&mut self.number, work));
            if !ready {
                return Ok(true);
            }
            *work = work.saturating_sub(1);
            let argc = to_int(
                self.globals[ARGC as usize]
                    .scalar
                    .as_ref()
                    .map_or(0.0, Value::num),
            );
            if (self.arg_index as i128) + 1 >= argc {
                break;
            }
            let next = self.arg_index + 1;
            let key = next.to_string().into_bytes();
            let operand = if let Some(operand) = self.operand.take() {
                operand
            } else {
                let Some(slot) = self.arrays.items[argv].get(&key).cloned() else {
                    self.arg_index = next;
                    continue;
                };
                self.coerce(slot, CoerceTarget::Operand, work)?;
                if self.pending.is_some() {
                    return Ok(true);
                }
                self.operand.take().expect("operand conversion finished")
            };
            self.arg_index = next;
            if operand.is_empty() {
                continue;
            }
            if let Some((name, value)) = split_assignment(&operand) {
                let var = match name.as_slice() {
                    b"NF" => Some(Var::Nf),
                    b"NR" => Some(Var::Nr),
                    b"FNR" => Some(Var::Fnr),
                    _ => self
                        .code
                        .globals
                        .get(&name)
                        .map(|&index| Var::Global(index)),
                };
                if let Some(var) = var {
                    self.store(var, strnum(value))?;
                    if self.pending.is_some() {
                        return Ok(true);
                    }
                }
                continue;
            }
            self.read_operand = true;
            self.start_file(operand.to_vec());
            let fd = self.io.fd();
            self.io.main = Some(Reader::new(
                fd,
                Some((operand.to_vec(), Opening::Operand(self.arg_index))),
            ));
            return Ok(true);
        }
        if self.read_operand {
            return Ok(false);
        }
        self.read_operand = true;
        self.start_file(b"-".to_vec());
        let fd = self.io.fd();
        self.io.main = Some(Reader::new(fd, Some((b"-".to_vec(), Opening::Name))));
        Ok(true)
    }

    /// Read the next main-input record into `$0`, counting it in NR and
    /// FNR: Some(false) once the input is exhausted, None while it waits
    /// on the host. What the main loop and a plain getline both read.
    /// Whether the run has read the last record any rule can act on
    /// (`stop_after`) from its last operand, a file: what is left of it no
    /// rule reads and no operand after it waits on, though awk would read
    /// it through.
    fn past_last_print(&self) -> bool {
        let Some(bound) = self.code.stop_after else {
            return false;
        };
        if self.nr < bound || self.io.main.is_none() || crate::descriptor(&self.main_name) {
            return false;
        }
        let argc = to_int(
            self.globals[ARGC as usize]
                .scalar
                .as_ref()
                .map_or(0.0, Value::num),
        );
        (self.arg_index as i128) + 1 >= argc
    }

    /// Whether the rest of the last file may go unread: the host finds it
    /// a file and not a named pipe, whose writer would meet a closed
    /// reader (`request::leaves_unread`); None while the host's answer is
    /// out. The host is asked once a file.
    fn leaves_unread(&mut self) -> Option<bool> {
        if self.io.unread.asks(&self.main_name) {
            self.io.push(Request::StatUnread {
                path: self.main_name.clone(),
            });
        }
        self.io.unread.answer()
    }

    fn next_main(&mut self, work: &mut u64) -> Result<Option<bool>, Vec<u8>> {
        Ok(self.next_main_record(work)?.map(|record| match record {
            Some(text) => {
                self.set_record(text);
                true
            }
            None => false,
        }))
    }

    fn next_main_record(&mut self, work: &mut u64) -> Result<Option<Option<Text>>, Vec<u8>> {
        loop {
            if *work == 0 {
                return Ok(None);
            }
            if let Some(main) = &mut self.io.main {
                let rs = special(&self.globals, RS);
                match main.next(&rs, &mut self.regexes, work)? {
                    Next::Record(text) => {
                        self.nr += 1.0;
                        self.fnr += 1.0;
                        return Ok(Some(Some(text)));
                    }
                    Next::End => self.io.main = None,
                    Next::Failed(detail) => {
                        return Err(input_failure(&self.main_name, &detail));
                    }
                    Next::Busy => return Ok(None),
                    Next::Pending => {
                        let (request, waits) = (main.read(), main.descriptor);
                        self.io.read(request, waits);
                        return Ok(None);
                    }
                }
            }
            if !self.open_operand(work)? {
                return Ok(Some(None));
            }
            if self.pending.is_some() {
                return Ok(None);
            }
        }
    }

    /// Push a getline's result: its status, then the record when it has a
    /// target, else the record becomes `$0`.
    fn getline_result(&mut self, record: Option<Text>, failed: bool, target: bool) {
        let status = match (&record, failed) {
            (_, true) => -1.0,
            (Some(_), _) => 1.0,
            (None, _) => 0.0,
        };
        self.stack.push(Value::Num(status));
        match (record, target) {
            (Some(record), true) => self.stack.push(strnum(record)),
            (Some(record), false) => self.set_record(record),
            (None, true) => self.stack.push(Value::Uninit),
            (None, false) => {}
        }
    }

    /// A plain getline reads the main input and counts NR and FNR; a file
    /// or a command does not, as in mawk 1.3.4. A file that cannot be read
    /// answers -1 without a message, but standard input is open already, so
    /// a read of it that fails ends the run, as mawk's does.
    fn getline(&mut self, kind: GetlineKind, target: bool, work: &mut u64) -> Step {
        match kind {
            GetlineKind::Plain => match self.next_main_record(work)? {
                None => self.wait(0),
                Some(found) => {
                    self.getline_result(found, false, target);
                    Ok(())
                }
            },
            GetlineKind::File => {
                let name = self.top_text();
                let rs = self.special_text(RS);
                if !self.io.files_in.contains(&name) {
                    let fd = self.io.fd();
                    let reader = Reader::new(fd, Some((name.to_vec(), Opening::Name)));
                    self.io.files_in.insert(name.clone(), reader);
                }
                let reader = self.io.files_in.get_mut(&name).expect("just opened");
                match reader.next(&rs, &mut self.regexes, work)? {
                    Next::Busy => self.wait(0),
                    Next::Pending => {
                        let (request, waits) = (reader.read(), reader.descriptor);
                        self.io.read(request, waits);
                        self.wait(0)
                    }
                    next => {
                        if let Next::Failed(detail) = &next
                            && STDIN_NAMES.contains(&name.as_slice())
                        {
                            return Err(input_failure(b"-", detail));
                        }
                        let failed = matches!(next, Next::Failed(_));
                        let record = match next {
                            Next::Record(text) => Some(text),
                            _ => None,
                        };
                        if failed {
                            self.io.files_in.remove(&name);
                        }
                        self.stack.pop();
                        self.getline_result(record, failed, target);
                        Ok(())
                    }
                }
            }
            GetlineKind::Command => {
                let command = self.top_text();
                if self.stage == 1 {
                    let status = self.io.run_status.take().unwrap_or(0.0);
                    if let Some((_, pipe_status)) = self.io.pipes_in.get_mut(&command) {
                        *pipe_status = status;
                    }
                    self.stage = 0;
                }
                if !self.io.pipes_in.contains(&command) {
                    self.io.before_command();
                    let fd = self.io.fd();
                    self.io
                        .pipes_in
                        .insert(command.clone(), (Reader::new(fd, None), 0.0));
                    self.io.run(Request::Run {
                        command: command.to_vec(),
                        stdin: None,
                        stdout: Some(fd),
                    });
                    return self.wait(1);
                }
                let rs = self.special_text(RS);
                let (reader, _) = self.io.pipes_in.get_mut(&command).expect("just checked");
                match reader.next(&rs, &mut self.regexes, work)? {
                    Next::Busy => self.wait(0),
                    Next::Pending => {
                        let (request, waits) = (reader.read(), reader.descriptor);
                        self.io.read(request, waits);
                        self.wait(0)
                    }
                    next => {
                        let record = match next {
                            Next::Record(text) => Some(text),
                            _ => None,
                        };
                        self.stack.pop();
                        self.getline_result(record, false, target);
                        Ok(())
                    }
                }
            }
        }
    }

    /// print and printf. A file opened with `>` is emptied when it is
    /// opened, and what is printed to it waits until a flush, a close or
    /// the end of a record, so reading it back before closing it reads
    /// what was flushed.
    fn print(
        &mut self,
        formatted: bool,
        count: usize,
        redirect: Option<RedirKind>,
        work: &mut u64,
    ) -> Step {
        let name = redirect.map(|_| self.top_text());
        if self.stage == 0 {
            if let (Some(kind), Some(name)) = (redirect, &name) {
                if kind == RedirKind::Pipe {
                    if !self.io.pipes_out.contains(name) {
                        self.io.before_command();
                        let fd = self.io.fd();
                        self.io.pipes_out.insert(
                            name.clone(),
                            OutPipe {
                                fd,
                                buf: Vec::new(),
                            },
                        );
                        if !self.io.idle() {
                            return self.wait(1);
                        }
                    }
                } else if !STDOUT_NAMES.contains(&name.as_slice())
                    && name.as_slice() != STDERR_NAME
                    && !self.io.files_out.contains(name)
                {
                    self.io.files_out.insert(name.clone(), OutFile::default());
                    if kind == RedirKind::File {
                        self.io.push(Request::Write {
                            path: name.to_vec(),
                            mode: WriteMode::Truncate,
                            data: Vec::new(),
                        });
                        return self.wait(1);
                    }
                }
            }
        }
        if !formatted && count == 0 && !self.record.prepare_text(&self.globals, work)? {
            return self.wait(1);
        }
        self.stage = 0;
        if !formatted && redirect.is_none() && self.print_direct(count, work) {
            return Ok(());
        }
        let base = self.stack.len() - count - usize::from(redirect.is_some());
        let mut args = std::mem::take(&mut self.print_args);
        args.extend(self.stack.drain(base..));
        args.truncate(count);
        let target = redirect.zip(name);
        if formatted {
            if args.is_empty() {
                return Err(b"awk: printf needs a format".to_vec());
            }
            let format = args.remove(0).into_text();
            self.pending = Some(Pending::Format(Box::new(FormatTask {
                formatter: Formatter::new(format, args, self.special_text(CONVFMT)),
                target: OutputTarget::Print(target),
            })));
        } else {
            if args.is_empty() {
                args.push(string(self.record.text().clone()));
            }
            self.pending = Some(Pending::Print {
                print: Print::new(
                    args,
                    self.special_text(OFMT),
                    self.special_text(OFS),
                    self.special_text(ORS),
                    std::mem::take(&mut self.print_output),
                ),
                target: OutputTarget::Print(target),
            });
        }
        Ok(())
    }

    /// A `print` to standard output of text alone, written there at once
    /// when the steps a `Print` and its output would spend are there: one
    /// for each byte, 16 for each argument and 16 for the record's end.
    fn print_direct(&mut self, count: usize, work: &mut u64) -> bool {
        let base = self.stack.len() - count;
        let args = &self.stack[base..];
        if args
            .iter()
            .any(|value| matches!(value, Value::Num(_) | Value::Array(_)))
        {
            return false;
        }
        let ofs = special(&self.globals, OFS);
        let ors = special(&self.globals, ORS);
        let record = (count == 0).then(|| self.record.text());
        let body = match record {
            Some(text) => text.len(),
            None => args
                .iter()
                .map(|value| value.text().map_or(0, |text| text.len()))
                .fold(
                    ofs.len().saturating_mul(count.saturating_sub(1)),
                    usize::saturating_add,
                ),
        };
        let len = body.saturating_add(ors.len());
        let cost = len as u64 + 16 * (count.max(1) as u64 + 1);
        if len > MAX_HELD || *work < cost {
            return false;
        }
        *work -= cost;
        match record {
            Some(text) => self.io.stdout(text),
            None => {
                for (at, value) in args.iter().enumerate() {
                    if at > 0 {
                        self.io.stdout(&ofs);
                    }
                    if let Some(text) = value.text() {
                        self.io.stdout(text);
                    }
                }
            }
        }
        self.io.stdout(&ors);
        self.stack.truncate(base);
        true
    }

    fn emit(&mut self, body: &[u8], target: Option<&(RedirKind, Text)>) {
        let Some((kind, name)) = target else {
            self.io.stdout(body);
            return;
        };
        if *kind == RedirKind::Pipe {
            let pipe = self
                .io
                .pipes_out
                .get_mut(name)
                .expect("opened before rendering");
            pipe.buf.extend_from_slice(body);
            if pipe.buf.len() >= FLUSH {
                let (fd, data) = (pipe.fd, std::mem::take(&mut pipe.buf));
                self.io.push(Request::Spool { fd, data });
            }
        } else if STDOUT_NAMES.contains(&name.as_slice()) {
            self.io.stdout(body);
        } else if name.as_slice() == STDERR_NAME {
            self.io.err.extend_from_slice(body);
        } else if let Some(file) = self.io.files_out.get_mut(name) {
            file.buf.extend_from_slice(body);
            if file.queued.is_none() {
                file.queued = Some(self.io.written.len());
                self.io.written.push(name.clone());
            }
            if file.buf.len() >= FLUSH {
                self.io.send_file(name);
            }
        }
    }

    /// Run an output pipe's command on everything printed to it.
    fn close_pipe(&mut self, command: Text, pipe: OutPipe) {
        if !pipe.buf.is_empty() {
            self.io.push(Request::Spool {
                fd: pipe.fd,
                data: pipe.buf,
            });
        }
        self.io.send_files();
        self.io.run(Request::Run {
            command: command.to_vec(),
            stdin: Some(pipe.fd),
            stdout: None,
        });
    }

    /// close(): a command answers its exit status, a file 0, and a name
    /// nothing is open under -1.
    fn close(&mut self) -> Step {
        let name = self.top_text();
        if self.stage == 0 {
            if let Some(pipe) = self.io.pipes_out.remove(&name) {
                self.close_pipe(name, pipe);
                return self.wait(1);
            }
            self.stage = 1;
            self.io.run_status = None;
        }
        if self.stage == 1 {
            let mut status = self.io.run_status.take().unwrap_or(-1.0);
            if let Some((reader, pipe_status)) = self.io.pipes_in.remove(&name) {
                if reader.live() {
                    self.io.push(Request::Close { fd: reader.fd });
                }
                status = pipe_status;
            }
            if self.io.files_out.contains(&name) {
                self.io.send_file(&name);
                if let Some(at) = self.io.files_out.remove(&name).and_then(|file| file.queued) {
                    self.io.written.swap_remove(at);
                    if let Some(moved) = self.io.written.get(at) {
                        if let Some(file) = self.io.files_out.get_mut(moved) {
                            file.queued = Some(at);
                        }
                    }
                }
                self.io.push(Request::Flush {
                    path: Some(name.to_vec()),
                });
                status = 0.0;
            }
            if let Some(reader) = self.io.files_in.remove(&name) {
                if reader.live() {
                    self.io.push(Request::Close { fd: reader.fd });
                }
                status = 0.0;
            }
            self.scratch = status;
            if !self.io.idle() {
                return self.wait(2);
            }
        }
        self.stage = 0;
        self.stack.pop();
        self.stack.push(Value::Num(self.scratch));
        Ok(())
    }

    /// fflush(): standard output and files, or one named stream. An output
    /// pipe runs only when closed, so flushing one flushes nothing.
    fn fflush(&mut self, has_name: bool) -> Step {
        if self.stage == 0 {
            let name = if has_name {
                self.top_text()
            } else {
                Text::default()
            };
            let mut status = 0.0;
            if name.is_empty() {
                self.io.before_command();
                if !self.io.files_out.is_empty() {
                    self.io.push(Request::Flush { path: None });
                }
            } else if STDOUT_NAMES.contains(&name.as_slice()) {
                self.io.flush_stdout();
            } else if self.io.files_out.contains(&name) {
                self.io.send_file(&name);
                self.io.push(Request::Flush {
                    path: Some(name.to_vec()),
                });
            } else if !self.io.pipes_out.contains(&name) {
                status = -1.0;
            }
            self.scratch = status;
            if !self.io.idle() {
                return self.wait(1);
            }
        }
        self.stage = 0;
        if has_name {
            self.stack.pop();
        }
        self.stack.push(Value::Num(self.scratch));
        Ok(())
    }

    /// system(): the command's output lands after awk's own.
    fn system(&mut self) -> Step {
        if self.stage == 0 {
            let command = self.top_text();
            self.io.before_command();
            self.io.run(Request::Run {
                command: command.to_vec(),
                stdin: None,
                stdout: None,
            });
            return self.wait(1);
        }
        self.stage = 0;
        let status = self.io.run_status.take().unwrap_or(0.0);
        self.stack.pop();
        self.stack.push(Value::Num(status));
        Ok(())
    }

    /// Close everything at exit: the output pipes run newest first, as
    /// mawk 1.3.4 closes them, their output landing ahead of any standard
    /// output still held; then the files are written out.
    fn finish(&mut self) -> Step {
        self.io.run_status = None;
        if let Some((command, pipe)) = self.io.pipes_out.pop_last() {
            self.close_pipe(command, pipe);
            return self.wait(0);
        }
        self.io.send_files();
        if !self.io.files_out.is_empty() {
            self.io.push(Request::Flush { path: None });
        }
        self.io.flush_stdout();
        self.done = true;
        Ok(())
    }
}

fn comparison(cmp: Cmp, order: std::cmp::Ordering) -> bool {
    match cmp {
        Cmp::Lt => order.is_lt(),
        Cmp::Le => order.is_le(),
        Cmp::Gt => order.is_gt(),
        Cmp::Ge => order.is_ge(),
        Cmp::Eq => order.is_eq(),
        Cmp::Ne => order.is_ne(),
    }
}

fn arith(op: u8, lhs: f64, rhs: f64, assign: bool) -> Result<f64, Vec<u8>> {
    let suffix = if assign { " in /=" } else { "" };
    Ok(match op {
        b'+' => lhs + rhs,
        b'-' => lhs - rhs,
        b'*' => lhs * rhs,
        b'/' => {
            if rhs == 0.0 {
                return Err(format!("awk: division by zero{suffix}").into_bytes());
            }
            lhs / rhs
        }
        b'%' => {
            if rhs == 0.0 {
                let suffix = if assign { " in %=" } else { " in %" };
                return Err(format!("awk: division by zero{suffix}").into_bytes());
            }
            if lhs.is_infinite() {
                f64::NAN
            } else {
                lhs % rhs
            }
        }
        _ => lhs.powf(rhs),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retained_field_keys_and_values_do_not_pin_original_records() {
        let program = br#"BEGIN { split(source,a); saved=a[1]; delete a; $0=source; key=$1; table[key]=1; source=""; $0="next" }"#;
        let mut input = b"id ".to_vec();
        input.extend(std::iter::repeat_n(b'x', 2 * 1024 * 1024));
        let code = super::super::compile::compile(&super::super::parser::parse(program).unwrap());
        let mut machine = Machine::new(
            code,
            Setup {
                memory: None,
                operands: Vec::new(),
                assignments: vec![(b"source".to_vec(), input)],
                fs: None,
                environ: Vec::new(),
            },
        );
        while !machine.done {
            machine.run(4096);
        }
        assert_eq!(machine.status, 0);
        for name in [b"saved".as_slice(), b"key"] {
            let index = machine.code.globals[name];
            let value = machine.load(Var::Global(index)).unwrap().into_text();
            assert_eq!(value.as_slice(), b"id");
            assert_eq!(value.storage_len(), 2);
        }
        let index = machine.code.globals[b"table".as_slice()];
        let id = machine.array(Arr::Global(index));
        let key = machine.arrays.items[id].next_key(&mut 0).unwrap();
        assert_eq!(key.as_slice(), b"id");
        assert_eq!(key.storage_len(), 2);
    }
}
