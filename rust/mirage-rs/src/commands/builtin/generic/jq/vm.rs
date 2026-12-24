// Adapted from jq 1.8.2 (MIT), src/execute.c and src/exec_stack.h. See licenses/third_party/jq.txt.

use std::sync::Arc;

use super::builtin::{
    self, Cfunc, Containing, Deleting, Indexing, Sorting, Splitting, Subtracting,
};
use super::fault::{Fault, fail};
use super::host::{self, Answer, Host, Messaging, Reply};
use super::meter::Limits;
use super::meter::{Charge, Meter};
use super::parse::Decoding;
use super::regex::Matching;
use super::time::{self, Clock};
use super::value::{Deferring, Dumping, Object, Parsing, Retirement, Value, deferring_into};

/// The most entries an emptied run keeps room for in each list of dead
/// values, which no charge covers.
const KEPT_ENTRIES: usize = 1 << 10;
/// The room for stack blocks a run keeps for the next.
const KEPT_BLOCKS: usize = 64;

#[derive(Clone, Copy, Debug)]
pub(crate) enum Target {
    Param(usize),
    New(usize),
}

/// A closure operand: the frame `level` hops up the static chain, and
/// either one of its parameter closures or one of its subfunctions.
#[derive(Clone, Copy, Debug)]
pub(crate) struct ClosureRef {
    pub(crate) level: usize,
    pub(crate) target: Target,
}

/// A variable operand: the frame `level` hops up, and its local slot.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Var {
    pub(crate) level: usize,
    pub(crate) index: usize,
}

#[derive(Debug)]
pub(crate) enum Op {
    LoadK(Value),
    PushKUnder(Value),
    ErrorK(Value),
    /// Raise the input as the program's own `error`.
    Raise,
    /// Raise again the error the last `try` caught, as whose it was.
    Reraise,
    Dup,
    Dup2,
    DupN,
    Pop,
    SubexpBegin,
    SubexpEnd,
    LoadV(Var),
    LoadVN(Var),
    StoreV(Var),
    StoreVN(Var),
    Append(Var),
    Index,
    IndexOpt,
    Each,
    EachOpt,
    Fork(usize),
    DestructureAlt(usize),
    TryBegin(usize),
    TryEnd,
    Jump(usize),
    JumpF(usize),
    Backtrack,
    Insert,
    Range(Var),
    PathBegin,
    PathEnd,
    GenLabel,
    CallBuiltin(Cfunc, usize),
    CallJq(ClosureRef, Vec<ClosureRef>),
    TailCallJq(ClosureRef, Vec<ClosureRef>),
    Ret,
}

#[derive(Debug, Default)]
pub(crate) struct Bytecode {
    pub(crate) ops: Vec<Op>,
    pub(crate) nlocals: usize,
    pub(crate) subfunctions: Vec<usize>,
}

/// Bytecode 0 is the top-level program.
#[derive(Debug, Default)]
pub(crate) struct Program {
    pub(crate) bytecodes: Vec<Bytecode>,
}

/// An error in flight: jq's invalid-with-message, which `try` wraps when
/// the error came from past its body. `Own` is one the program raised
/// with `error` itself, which jq never tells apart but gojq does.
#[derive(Clone, Debug)]
pub(crate) enum Raise {
    Error(Value),
    Own(Value),
    Wrapped(Box<Raise>),
}

type Ptr = usize;

#[derive(Clone, Copy)]
struct Closure {
    bc: usize,
    env: Ptr,
}

struct Frame {
    bc: usize,
    env: Ptr,
    retdata: Ptr,
    retaddr: Option<usize>,
    closures: Vec<Closure>,
    locals: Vec<Value>,
    _charge: Charge,
}

struct Fork {
    saved_data: Ptr,
    saved_frame: Ptr,
    path_len: usize,
    value_at_path: Value,
    subexp_nest: usize,
    ret: usize,
}

enum Block {
    Value(Value),
    Frame(Frame),
    Fork(Fork),
}

struct Entry {
    next: Ptr,
    block: Block,
}

/// jq's stack: a forest of blocks in one arena. A block is freed only when
/// it is the newest, so a fork point keeps everything below it alive and
/// popping beneath one copies instead of freeing. Pointer 0 is "none";
/// block `p` lives at `entries[p - 1]`.
#[derive(Default)]
struct Arena {
    entries: Vec<Entry>,
    charge: Charge,
}

impl Arena {
    fn will_free(&self, p: Ptr) -> bool {
        p == self.entries.len()
    }

    fn push(&mut self, next: Ptr, block: Block) -> Ptr {
        self.entries.push(Entry { next, block });
        self.charge
            .set(self.entries.capacity() * std::mem::size_of::<Entry>());
        self.entries.len()
    }

    /// Keep the room of this empty stack for the next run, up to
    /// `KEPT_BLOCKS`, uncharged until that run fills it.
    fn rest(&mut self) {
        self.entries.shrink_to(KEPT_BLOCKS);
        self.charge.set(0);
    }

    fn next(&self, p: Ptr) -> Ptr {
        self.entries[p - 1].next
    }

    fn take(&mut self, p: Ptr) -> Option<Block> {
        if self.will_free(p) {
            self.entries.pop().map(|entry| entry.block)
        } else {
            None
        }
    }

    fn frame(&self, p: Ptr) -> &Frame {
        match &self.entries[p - 1].block {
            Block::Frame(frame) => frame,
            _ => unreachable!("not a frame"),
        }
    }

    fn frame_mut(&mut self, p: Ptr) -> &mut Frame {
        match &mut self.entries[p - 1].block {
            Block::Frame(frame) => frame,
            _ => unreachable!("not a frame"),
        }
    }

    fn value_mut(&mut self, p: Ptr) -> &mut Value {
        match &mut self.entries[p - 1].block {
            Block::Value(value) => value,
            _ => unreachable!("not a value"),
        }
    }
}

/// What `halt` and `halt_error` leave: the message to print, if any, and
/// the exit code.
#[derive(Debug)]
pub(crate) struct Halt {
    pub(crate) message: Option<Value>,
    pub(crate) code: Option<f64>,
}

pub(crate) enum Next {
    Output(Value),
    Error(Raise),
    Halt(Halt),
    Done,
    Paused,
    /// `input` waits on the host's reply.
    Input,
}

enum Flow {
    Go,
    Backtrack,
    Raise(Raise),
    Yield(Value),
    Input,
    /// A builtin ran out of steps: the same instruction runs again.
    Pause,
}

pub(crate) enum Pending {
    Match(Box<Matching>),
    Sort(Box<Sorting>),
    Dump(Box<Dumping>),
    Parse(Box<Decoding>),
    Read(Box<Parsing>),
    Message(Box<Messaging>),
    Subtract(Box<Subtracting>),
    Split(Box<Splitting>),
    Index(Box<Indexing>),
    Contain(Box<Containing>),
    Delete(Box<Deleting>),
}

impl Pending {
    fn retire(&mut self) -> Option<Value> {
        match self {
            Self::Match(task) => task.retire(),
            Self::Sort(task) => task.retire(),
            Self::Dump(task) => task.retire(),
            Self::Parse(task) => task.retire(),
            Self::Read(task) => task.retire(),
            Self::Message(task) => task.retire(),
            Self::Subtract(task) => task.retire(),
            Self::Split(task) => task.retire(),
            Self::Index(task) => task.retire(),
            Self::Contain(task) => task.retire(),
            Self::Delete(task) => task.retire(),
        }
    }

    pub(crate) fn begin(f: Cfunc, args: &mut [Value]) -> Option<Result<Pending, Fault>> {
        if let (Cfunc::DelPaths, [root, paths, ..]) = (f, &mut *args) {
            let root = std::mem::replace(root, Value::Null);
            return Some(Deleting::begin(root, paths).map(|d| Pending::Delete(Box::new(d))));
        }
        let input = &args[0];
        let dump = || Ok(Pending::Dump(Box::new(Dumping::begin(input.clone()))));
        let format = match args.get(1) {
            Some(Value::String(name)) if f == Cfunc::Format => Some(builtin::format_name(name)),
            _ => None,
        };
        Some(match f {
            Cfunc::Debug | Cfunc::Stderr => Ok(Pending::Message(Box::new(Messaging::begin(
                f,
                input.clone(),
            )))),
            Cfunc::MatchImpl => Matching::begin(args).map(|m| Pending::Match(Box::new(m))),
            Cfunc::Sort
            | Cfunc::SortByImpl
            | Cfunc::GroupByImpl
            | Cfunc::Unique
            | Cfunc::UniqueByImpl
            | Cfunc::Min
            | Cfunc::Max
            | Cfunc::MinByImpl
            | Cfunc::MaxByImpl => builtin::sorting(f, args).map(|s| Pending::Sort(Box::new(s))),
            Cfunc::ToJson => dump(),
            Cfunc::ToString if !matches!(input, Value::String(_)) => dump(),
            Cfunc::Format if format == Some("json") => dump(),
            Cfunc::Format if format == Some("text") && !matches!(input, Value::String(_)) => dump(),
            Cfunc::FromJson => match input {
                Value::String(text) => {
                    Ok(Pending::Parse(Box::new(Decoding::from_text(text.clone()))))
                }
                _ => return None,
            },
            Cfunc::Minus => Ok(Pending::Subtract(Box::new(Subtracting::begin(args)?))),
            Cfunc::Split | Cfunc::Divide | Cfunc::Explode => {
                Ok(Pending::Split(Box::new(Splitting::begin(f, args)?)))
            }
            Cfunc::StrIndices => Ok(Pending::Index(Box::new(Indexing::text(args)?))),
            Cfunc::Contains => Ok(Pending::Contain(Box::new(Containing::begin(
                input,
                args.get(1)?,
            )?))),
            _ => return None,
        })
    }

    pub(crate) fn run(&mut self, budget: &mut u64, limits: Limits) -> Option<Result<Value, Fault>> {
        if *budget == 0 {
            *budget = 1;
        }
        match self {
            Pending::Match(matching) => matching.run(budget, limits),
            Pending::Sort(sorting) => sorting.run(budget),
            Pending::Dump(dumping) => match dumping.run(budget) {
                Some(text) => Some(builtin::string_limit(text, limits)),
                None if dumping.written() > limits.bytes => {
                    Some(Err(builtin::string_too_long(limits)))
                }
                None => None,
            },
            Pending::Parse(decoding) => decoding.run(budget).map(|result| result.map_err(fail)),
            Pending::Subtract(subtracting) => subtracting.run(budget),
            Pending::Split(splitting) => splitting.run(budget, limits.items),
            Pending::Index(indexing) => indexing.run(budget, limits.items),
            Pending::Contain(containing) => containing.run(budget),
            Pending::Delete(deleting) => deleting.run(budget, limits),
            Pending::Message(messaging) => messaging.run(budget, limits),
            Pending::Read(_) => unreachable!("a document reader is retired outside the VM"),
        }
    }
}

/// One run of a program over one input. Every piece of state jq keeps in
/// `jq_state` or in `jq_next`'s locals is a field here, so `next` can
/// stop between any two instructions and pick up where it stopped.
pub(crate) struct Vm {
    program: Arc<Program>,
    arena: Arena,
    stk_top: Ptr,
    curr_frame: Ptr,
    fork_top: Ptr,
    subexp_nest: usize,
    path: Value,
    value_at_path: Value,
    error: Option<Raise>,
    /// Whether the error the last `try` caught was the program's own.
    caught_own: bool,
    halted: Option<Halt>,
    next_label: u64,
    pc: usize,
    backtracking: bool,
    restore: bool,
    initial: bool,
    limits: Limits,
    meter: Arc<Meter>,
    teardown: Vec<Retirement>,
    /// The emptied list `next` defers dropped containers into.
    sink: Vec<Retirement>,
    /// The emptied list a builtin's operands are taken off the stack into.
    args: Vec<Value>,
    clock: Clock,
    pub(crate) steps: u64,
    pub(crate) host: Host,
    pending: Option<Pending>,
    retired: Vec<Pending>,
    retiring_roots: bool,
}

impl Vm {
    pub(crate) fn start(
        program: Arc<Program>,
        input: Value,
        limits: Limits,
        meter: Arc<Meter>,
    ) -> Self {
        let mut vm = Self::retiring(program, limits, meter);
        vm.begin(input);
        vm
    }

    /// Empty this run, which retired whole, for the next run to start in.
    /// It gives back all it charged and keeps only the room its stack and
    /// its emptied lists grew to, up to `KEPT_BLOCKS` and `KEPT_ENTRIES`
    /// each, which no charge covers.
    pub(crate) fn empty(&mut self) {
        let mut arena = std::mem::take(&mut self.arena);
        let args = std::mem::take(&mut self.args);
        arena.rest();
        let mut teardown = std::mem::take(&mut self.teardown);
        let mut sink = std::mem::take(&mut self.sink);
        let mut retired = std::mem::take(&mut self.retired);
        teardown.shrink_to(KEPT_ENTRIES);
        sink.shrink_to(KEPT_ENTRIES);
        retired.shrink_to(KEPT_ENTRIES);
        *self = Self::retiring(
            Arc::clone(&self.program),
            self.limits,
            Arc::clone(&self.meter),
        );
        self.arena = arena;
        self.args = args;
        self.teardown = teardown;
        self.sink = sink;
        self.retired = retired;
    }

    /// Start the run on `input`: in a run just made, or one `empty`
    /// emptied.
    pub(crate) fn begin(&mut self, input: Value) {
        let nlocals = self.program.bytecodes[0].nlocals;
        self.curr_frame = self.arena.push(
            0,
            Block::Frame(Frame {
                bc: 0,
                env: 0,
                retdata: 0,
                retaddr: None,
                closures: Vec::new(),
                locals: vec![Value::Null; nlocals],
                _charge: Charge::open(nlocals * std::mem::size_of::<Value>()),
            }),
        );
        self.push(input);
        self.save(0, (self.stk_top, self.curr_frame));
    }

    pub(crate) fn retiring(program: Arc<Program>, limits: Limits, meter: Arc<Meter>) -> Self {
        Self {
            program,
            arena: Arena::default(),
            stk_top: 0,
            curr_frame: 0,
            fork_top: 0,
            subexp_nest: 0,
            path: Value::Null,
            value_at_path: Value::Null,
            error: None,
            caught_own: false,
            halted: None,
            next_label: 0,
            pc: 0,
            backtracking: false,
            restore: true,
            initial: true,
            limits,
            meter,
            teardown: Vec::new(),
            sink: Vec::new(),
            args: Vec::new(),
            clock: Clock::default(),
            steps: 0,
            host: Host::default(),
            pending: None,
            retired: Vec::new(),
            retiring_roots: false,
        }
    }

    /// Hand the run the host's clock and time zone.
    pub(crate) fn set_clock(&mut self, clock: Clock) {
        self.clock = clock;
    }

    #[cfg(test)]
    pub(crate) fn blocks(&self) -> usize {
        self.arena.entries.len()
    }

    /// Free up to `count` nodes: stack blocks newest first, then the
    /// values they held, one container level at a time, so a deep or wide
    /// value is freed across calls too. True once nothing is left.
    /// Cancellation retires a run this way, a bounded slice at a time.
    pub(crate) fn retire(&mut self, count: usize) -> bool {
        let mut left = count;
        while left > 0 {
            left = left.saturating_sub(1);
            if let Some(weight) = self.retire_dead() {
                left = left.saturating_sub(weight);
                continue;
            }
            if let Some(task) = &mut self.pending {
                match task.retire() {
                    Some(value) => self.teardown.push(Retirement::value(value)),
                    None => self.pending = None,
                }
                continue;
            }
            match self.arena.entries.pop() {
                Some(entry) => match entry.block {
                    Block::Value(value) => left = left.saturating_sub(self.retire_value(value)),
                    Block::Frame(frame) if frame.locals.is_empty() => {}
                    Block::Frame(frame) => self.teardown.push(Retirement::values(frame.locals)),
                    Block::Fork(fork) => {
                        left = left.saturating_sub(self.retire_value(fork.value_at_path));
                    }
                },
                None if !self.retiring_roots => {
                    self.retiring_roots = true;
                    for root in [
                        std::mem::replace(&mut self.path, Value::Null),
                        std::mem::replace(&mut self.value_at_path, Value::Null),
                        std::mem::replace(&mut self.host.env, Value::Null),
                        std::mem::replace(&mut self.host.origin, Value::Null),
                        std::mem::replace(&mut self.host.filename, Value::Null),
                    ] {
                        left = left.saturating_sub(self.retire_value(root));
                    }
                }
                None => {
                    if let Some(raise) = self.error.take() {
                        match raise {
                            Raise::Error(value) | Raise::Own(value) => {
                                self.teardown.push(Retirement::value(value))
                            }
                            Raise::Wrapped(inner) => self.error = Some(*inner),
                        }
                        continue;
                    }
                    if let Some(halt) = self.halted.take() {
                        if let Some(value) = halt.message {
                            self.teardown.push(Retirement::value(value));
                        }
                        continue;
                    }
                    if let Some(reply) = self.host.take_reply() {
                        if let Reply::Value(value) = reply {
                            self.teardown.push(Retirement::value(value));
                        }
                        continue;
                    }
                    if self.host.messages.pop().is_some() {
                        if self.host.messages.is_empty() {
                            self.host.reset_messages();
                        }
                        continue;
                    }
                    break;
                }
            }
        }
        self.arena.entries.is_empty()
            && self.teardown.is_empty()
            && self.pending.is_none()
            && self.retired.is_empty()
            && self.retiring_roots
            && self.error.is_none()
            && self.halted.is_none()
            && self.host.reply.is_none()
            && self.host.messages.is_empty()
    }

    /// Free one node of what the run dropped, or one light value whole:
    /// what that weighed, None when nothing waits.
    fn retire_dead(&mut self) -> Option<usize> {
        if let Some(chunk) = self.teardown.last_mut() {
            match chunk.next() {
                Some(value) => match Retirement::free(value) {
                    Ok(weight) => return Some(weight),
                    Err(value) => self.teardown.extend(Retirement::split(value)),
                },
                None => {
                    self.teardown.pop();
                }
            }
            return Some(1);
        }
        if let Some(task) = self.retired.last_mut() {
            match task.retire() {
                Some(value) => return Some(self.retire_value(value)),
                None => {
                    self.retired.pop();
                }
            }
            return Some(1);
        }
        None
    }

    /// Free `value` now when it is light, else with the run's other dead
    /// values: what freeing it weighed so far.
    pub(crate) fn retire_value(&mut self, value: Value) -> usize {
        Retirement::free(value).unwrap_or_else(|value| {
            self.teardown.push(Retirement::value(value));
            1
        })
    }

    pub(crate) fn retire_reading(&mut self, parsing: Box<Parsing>) {
        self.retired.push(Pending::Read(parsing));
    }

    pub(crate) fn retire_output(&mut self, dumping: Dumping) {
        match dumping.into_retired() {
            Ok(values) if values.is_empty() => {}
            Ok(values) => self.teardown.push(Retirement::values(values)),
            Err(dumping) => self.retired.push(Pending::Dump(Box::new(dumping))),
        }
    }

    fn push(&mut self, value: Value) {
        self.stk_top = self.arena.push(self.stk_top, Block::Value(value));
    }

    fn pop(&mut self) -> Value {
        let p = self.stk_top;
        let next = self.arena.next(p);
        let value = match self.arena.take(p) {
            Some(Block::Value(value)) => value,
            Some(_) => unreachable!("not a value"),
            None => self.arena.value_mut(p).clone(),
        };
        self.stk_top = next;
        value
    }

    fn popn(&mut self) -> Value {
        let p = self.stk_top;
        let next = self.arena.next(p);
        let value = match self.arena.take(p) {
            Some(Block::Value(value)) => value,
            Some(_) => unreachable!("not a value"),
            None => std::mem::replace(self.arena.value_mut(p), Value::Null),
        };
        self.stk_top = next;
        value
    }

    fn path_len(&self) -> usize {
        match &self.path {
            Value::Array(items) => items.len(),
            _ => 0,
        }
    }

    fn save(&mut self, ret: usize, (data, frame): (Ptr, Ptr)) {
        let fork = Fork {
            saved_data: self.stk_top,
            saved_frame: self.curr_frame,
            path_len: self.path_len(),
            value_at_path: self.value_at_path.clone(),
            subexp_nest: self.subexp_nest,
            ret,
        };
        self.fork_top = self.arena.push(self.fork_top, Block::Fork(fork));
        self.stk_top = data;
        self.curr_frame = frame;
    }

    fn here(&self) -> (Ptr, Ptr) {
        (self.stk_top, self.curr_frame)
    }

    fn frame_pop(&mut self) {
        let p = self.curr_frame;
        let next = self.arena.next(p);
        self.arena.take(p);
        self.curr_frame = next;
    }

    fn unwind(&mut self) -> Option<usize> {
        while !self.arena.will_free(self.fork_top) {
            if self.arena.will_free(self.stk_top) {
                self.pop();
            } else if self.arena.will_free(self.curr_frame) {
                self.frame_pop();
            } else {
                unreachable!("orphaned stack block");
            }
        }
        if self.fork_top == 0 {
            return None;
        }
        let next = self.arena.next(self.fork_top);
        let Some(Block::Fork(fork)) = self.arena.take(self.fork_top) else {
            unreachable!("not a fork point");
        };
        self.stk_top = fork.saved_data;
        self.curr_frame = fork.saved_frame;
        if let Value::Array(items) = &mut self.path {
            Arc::make_mut(items).truncate(fork.path_len);
        }
        self.value_at_path = fork.value_at_path;
        self.subexp_nest = fork.subexp_nest;
        self.fork_top = next;
        Some(fork.ret)
    }

    fn tracking(&self) -> bool {
        self.subexp_nest == 0 && matches!(self.path, Value::Array(_))
    }

    fn path_intact(&self, curr: &Value) -> bool {
        !self.tracking() || curr.identical(&self.value_at_path)
    }

    fn path_append(&mut self, component: Value, value_at_path: Value) {
        if self.tracking() {
            if let Value::Array(items) = &mut self.path {
                Arc::make_mut(items).push(component);
            }
            self.value_at_path = value_at_path;
        }
    }

    fn level(&self, level: usize) -> Ptr {
        let mut frame = self.curr_frame;
        for _ in 0..level {
            frame = self.arena.frame(frame).env;
        }
        frame
    }

    fn local(&mut self, var: Var) -> &mut Value {
        let frame = self.level(var.level);
        &mut self.arena.frame_mut(frame).locals[var.index]
    }

    fn closure(&self, at: ClosureRef) -> Closure {
        let p = self.level(at.level);
        let frame = self.arena.frame(p);
        match at.target {
            Target::New(i) => Closure {
                bc: self.program.bytecodes[frame.bc].subfunctions[i],
                env: p,
            },
            Target::Param(i) => frame.closures[i],
        }
    }

    /// Run until the next output, the end, an error, or `budget` steps.
    /// A container whose last reference drops meanwhile is freed with the
    /// run's other dead values, one node a step.
    pub(crate) fn next(&mut self, budget: &mut u64) -> Next {
        let deferred = deferring_into(std::mem::take(&mut self.sink));
        let next = self.advance(budget, &deferred);
        let mut sink = deferred.finish();
        self.teardown.append(&mut sink);
        self.sink = sink;
        next
    }

    fn advance(&mut self, budget: &mut u64, deferred: &Deferring) -> Next {
        if let Some(halt) = self.halted.take() {
            return Next::Halt(halt);
        }
        if self.restore {
            self.restore = false;
            match self.unwind() {
                Some(pc) => {
                    self.pc = pc;
                    self.backtracking = !self.initial;
                    self.initial = false;
                }
                None => return self.end(),
            }
        }
        let program = Arc::clone(&self.program);
        loop {
            if *budget == 0 {
                return Next::Paused;
            }
            *budget -= 1;
            self.steps += 1;
            if self.arena.entries.len() > self.limits.blocks {
                self.restore = true;
                self.error = None;
                return Next::Error(Raise::Error(Value::string(format!(
                    "jq stack limit of {} blocks exceeded",
                    self.limits.blocks
                ))));
            }
            if self.meter.exceeded() {
                self.restore = true;
                self.error = None;
                return Next::Error(Raise::Error(Value::string(format!(
                    "jq memory limit of {} bytes exceeded",
                    self.limits.memory
                ))));
            }
            deferred.collect(&mut self.teardown);
            if let Some(weight) = self.retire_dead() {
                *budget = budget.saturating_sub(weight as u64);
                continue;
            }
            let bc = self.arena.frame(self.curr_frame).bc;
            let pc = self.pc;
            let op = &program.bytecodes[bc].ops[pc];
            self.pc += 1;
            let backtracking = std::mem::take(&mut self.backtracking);
            let flow = if backtracking {
                let raising = self.error.is_some();
                self.back(op, raising)
            } else {
                self.forward(op, pc, budget)
            };
            match flow {
                Flow::Go => {}
                Flow::Yield(value) => {
                    self.restore = true;
                    return Next::Output(value);
                }
                Flow::Input => return Next::Input,
                Flow::Raise(raise) => {
                    self.error = Some(raise);
                    if let Some(next) = self.backtrack() {
                        return next;
                    }
                }
                Flow::Backtrack => {
                    if let Some(next) = self.backtrack() {
                        return next;
                    }
                }
                Flow::Pause => return Next::Paused,
            }
            if let Some(halt) = self.halted.take() {
                self.restore = true;
                return Next::Halt(halt);
            }
        }
    }

    fn backtrack(&mut self) -> Option<Next> {
        match self.unwind() {
            Some(pc) => {
                self.pc = pc;
                self.backtracking = true;
                None
            }
            None => Some(self.end()),
        }
    }

    fn end(&mut self) -> Next {
        self.restore = true;
        match self.error.take() {
            Some(raise) => Next::Error(raise),
            None => Next::Done,
        }
    }

    fn forward(&mut self, op: &Op, pc: usize, budget: &mut u64) -> Flow {
        match op {
            Op::LoadK(value) => {
                self.pop();
                self.push(value.clone());
            }
            Op::PushKUnder(value) => {
                let top = self.pop();
                self.push(value.clone());
                self.push(top);
            }
            Op::ErrorK(value) => return Flow::Raise(Raise::Error(value.clone())),
            Op::Raise => return Flow::Raise(Raise::Own(self.pop())),
            Op::Reraise => {
                let value = self.pop();
                return Flow::Raise(if self.caught_own {
                    Raise::Own(value)
                } else {
                    Raise::Error(value)
                });
            }
            Op::Dup => {
                let value = self.pop();
                self.push(value.clone());
                self.push(value);
            }
            Op::Dup2 => {
                let keep = self.pop();
                let value = self.pop();
                self.push(value.clone());
                self.push(keep);
                self.push(value);
            }
            Op::DupN => {
                let value = self.popn();
                self.push(value.clone());
                self.push(value);
            }
            Op::Pop => {
                self.pop();
            }
            Op::SubexpBegin => {
                let value = self.pop();
                self.push(value.clone());
                self.push(value);
                self.subexp_nest += 1;
            }
            Op::SubexpEnd => {
                self.subexp_nest -= 1;
                let a = self.pop();
                let b = self.pop();
                self.push(a);
                self.push(b);
            }
            Op::LoadV(var) => {
                self.pop();
                let value = self.local(*var).clone();
                self.push(value);
            }
            Op::LoadVN(var) => {
                self.popn();
                let value = std::mem::replace(self.local(*var), Value::Null);
                self.push(value);
            }
            Op::StoreVN(var) => {
                self.save(pc, self.here());
                let value = self.pop();
                *self.local(*var) = value;
            }
            Op::StoreV(var) => {
                let value = self.pop();
                *self.local(*var) = value;
            }
            Op::Append(var) => {
                let value = self.pop();
                let items = self.limits.items;
                match self.local(*var) {
                    Value::Array(list) => {
                        if list.len() >= items {
                            return Flow::Raise(Raise::Error(Value::string(format!(
                                "jq array limit of {items} elements exceeded"
                            ))));
                        }
                        Arc::make_mut(list).push(value)
                    }
                    _ => unreachable!("APPEND into a non-array"),
                }
            }
            Op::Insert => {
                let top = self.pop();
                let v = self.pop();
                let k = self.pop();
                let object = self.pop();
                let (Value::Object(mut fields), Value::String(key)) = (object, &k) else {
                    return Flow::Raise(Raise::Error(Value::string(format!(
                        "Cannot use {} ({}) as object key",
                        k.kind(),
                        k.dump_trunc()
                    ))));
                };
                Arc::make_mut(&mut fields).insert(key.clone().into(), v);
                self.push(Value::Object(fields));
                self.push(top);
            }
            Op::Index | Op::IndexOpt => {
                let t = self.pop();
                let k = self.pop();
                if !self.path_intact(&t) {
                    return Flow::Raise(Raise::Error(Value::string(format!(
                        "Invalid path expression near attempt to access element {} of {}",
                        k.dump_trunc(),
                        t.dump_trunc()
                    ))));
                }
                let found = match self.pending.take() {
                    Some(task) => self.resume(task, budget),
                    None => match Indexing::list(&t, &k) {
                        Some(task) => self.resume(Pending::Index(Box::new(task)), budget),
                        None => Some(builtin::get(&t, &k).map_err(Fault::Error)),
                    },
                };
                let Some(found) = found else {
                    self.push(k);
                    self.push(t);
                    self.pc = pc;
                    return Flow::Pause;
                };
                match found {
                    Ok(v) => {
                        self.path_append(k, v.clone());
                        self.push(v);
                    }
                    Err(Fault::Error(message)) => {
                        if matches!(op, Op::Index) {
                            return Flow::Raise(Raise::Error(message));
                        }
                        return Flow::Backtrack;
                    }
                    Err(Fault::Halt(..)) => unreachable!("indexing never halts"),
                }
            }
            Op::Each | Op::EachOpt => {
                let container = self.pop();
                if !self.path_intact(&container) {
                    return Flow::Raise(Raise::Error(Value::string(format!(
                        "Invalid path expression near attempt to iterate through {}",
                        container.dump_trunc()
                    ))));
                }
                if !matches!(container, Value::Array(_) | Value::Object(_)) {
                    if matches!(op, Op::Each) {
                        return Flow::Raise(Raise::Error(Value::string(format!(
                            "Cannot iterate over {} ({})",
                            container.kind(),
                            container.dump_trunc()
                        ))));
                    }
                    return Flow::Backtrack;
                }
                return self.each(container, 0, pc);
            }
            Op::Fork(_) | Op::DestructureAlt(_) => self.save(pc, self.here()),
            Op::TryBegin(_) => self.save(pc, self.here()),
            Op::TryEnd => self.save(pc, self.here()),
            Op::Jump(to) => self.pc = *to,
            Op::JumpF(to) => {
                let value = self.pop();
                if !value.truthy() {
                    self.pc = *to;
                }
                self.push(value);
            }
            Op::Backtrack => return Flow::Backtrack,
            Op::Range(var) => return self.range(*var, pc, false),
            Op::PathBegin => {
                let v = self.pop();
                self.push(self.path.clone());
                self.save(pc, self.here());
                self.push(Value::number(self.subexp_nest as f64));
                self.push(self.value_at_path.clone());
                self.push(v.clone());
                self.path = Value::array(Vec::new());
                self.value_at_path = v;
                self.subexp_nest = 0;
            }
            Op::PathEnd => {
                let v = self.pop();
                if !self.path_intact(&v) {
                    return Flow::Raise(Raise::Error(Value::string(format!(
                        "Invalid path expression with result {}",
                        v.dump_trunc()
                    ))));
                }
                let old_value = self.pop();
                let old_nest = self.pop().as_f64().unwrap_or(0.0) as usize;
                let restored = self.pop();
                let path = std::mem::replace(&mut self.path, restored);
                let spos = self.here();
                self.push(path.clone());
                self.save(pc, spos);
                self.push(path);
                self.subexp_nest = old_nest;
                self.value_at_path = old_value;
            }
            Op::GenLabel => {
                let mut label = Object::default();
                label.insert("__jq".into(), Value::number(self.next_label as f64));
                self.next_label += 1;
                self.push(Value::object(label));
            }
            Op::CallBuiltin(f, _)
                if host::is_host(*f) && !matches!(f, Cfunc::Debug | Cfunc::Stderr) =>
            {
                let input = self.pop();
                *budget = budget.saturating_sub(builtin::cost(std::slice::from_ref(&input)));
                match self.host.call(*f, input) {
                    Answer::Value(value) => {
                        self.push(value);
                        if self.host.queued >= crate::PIECE {
                            *budget = 0;
                        }
                    }
                    Answer::Raise(message) => return Flow::Raise(Raise::Error(message)),
                    Answer::Wait(input) => {
                        self.push(input);
                        self.pc = pc;
                        return Flow::Input;
                    }
                }
            }
            Op::CallBuiltin(f, nargs) => {
                let mut args = std::mem::take(&mut self.args);
                for _ in 0..*nargs {
                    args.push(self.pop());
                }
                let result = match self.pending.take() {
                    Some(task) => self.resume(task, budget),
                    None => {
                        *budget = budget.saturating_sub(builtin::cost(&args));
                        match Pending::begin(*f, &mut args) {
                            Some(Ok(task)) => self.resume(task, budget),
                            Some(Err(fault)) => Some(Err(fault)),
                            None => Some(match f {
                                Cfunc::GetPath => self.getpath(&args),
                                Cfunc::Mktime
                                | Cfunc::Gmtime
                                | Cfunc::Localtime
                                | Cfunc::Strftime
                                | Cfunc::StrfLocaltime
                                | Cfunc::Strptime => time::call(*f, &args, &self.clock),
                                _ => builtin::call(*f, &mut args, self.limits),
                            }),
                        }
                    }
                };
                let Some(result) = result else {
                    while let Some(arg) = args.pop() {
                        self.push(arg);
                    }
                    self.args = args;
                    self.pc = pc;
                    return Flow::Pause;
                };
                while let Some(arg) = args.pop() {
                    self.retire_value(arg);
                }
                self.args = args;
                match result {
                    Ok(value) => self.push(value),
                    Err(Fault::Error(message)) => return Flow::Raise(Raise::Error(message)),
                    Err(Fault::Halt(message, code)) => {
                        self.halted = Some(Halt { message, code });
                        self.push(Value::True);
                    }
                }
            }
            Op::CallJq(callee, args) => self.call(*callee, args, false),
            Op::TailCallJq(callee, args) => self.call(*callee, args, true),
            Op::Ret => {
                let value = self.pop();
                let frame = self.arena.frame(self.curr_frame);
                debug_assert_eq!(self.stk_top, frame.retdata);
                match frame.retaddr {
                    Some(ret) => {
                        self.pc = ret;
                        self.frame_pop();
                        self.push(value);
                    }
                    None => {
                        let spos = self.here();
                        self.push(Value::Null);
                        self.save(pc, spos);
                        return Flow::Yield(value);
                    }
                }
            }
        }
        Flow::Go
    }

    fn back(&mut self, op: &Op, raising: bool) -> Flow {
        match op {
            Op::Each | Op::EachOpt => {
                let at = self.pop().as_f64().unwrap_or(0.0) as usize;
                let container = self.pop();
                if raising {
                    return Flow::Backtrack;
                }
                self.each(container, at + 1, self.pc - 1)
            }
            Op::Fork(to) => {
                if raising {
                    return Flow::Backtrack;
                }
                self.pc = *to;
                Flow::Go
            }
            Op::DestructureAlt(next) => {
                if !raising {
                    self.pop();
                    return Flow::Backtrack;
                }
                self.error = None;
                self.pc = *next;
                Flow::Go
            }
            Op::StoreVN(var) => {
                *self.local(*var) = Value::Null;
                Flow::Backtrack
            }
            Op::TryBegin(handler) => {
                if !raising {
                    self.pop();
                    return Flow::Backtrack;
                }
                match self.error.take() {
                    Some(Raise::Wrapped(inner)) => {
                        self.error = Some(*inner);
                        Flow::Backtrack
                    }
                    Some(Raise::Error(message)) => self.catch(message, false, *handler),
                    Some(Raise::Own(message)) => self.catch(message, true, *handler),
                    None => Flow::Backtrack,
                }
            }
            Op::TryEnd => {
                if let Some(raise) = self.error.take() {
                    self.error = Some(Raise::Wrapped(Box::new(raise)));
                }
                Flow::Backtrack
            }
            Op::Range(var) => self.range(*var, self.pc - 1, raising),
            Op::PathBegin | Op::PathEnd => {
                self.path = self.pop();
                Flow::Backtrack
            }
            Op::Ret => Flow::Backtrack,
            _ => unreachable!("no backtrack handler for {op:?}"),
        }
    }

    /// Hand a caught error's message to the `try`'s handler.
    fn catch(&mut self, message: Value, own: bool, handler: usize) -> Flow {
        self.caught_own = own;
        self.pop();
        self.push(message);
        self.pc = handler;
        Flow::Go
    }

    fn each(&mut self, container: Value, at: usize, pc: usize) -> Flow {
        let (len, key, item) = match &container {
            Value::Array(items) => (
                items.len(),
                Value::number(at as f64),
                items.get(at).cloned(),
            ),
            Value::Object(fields) => match fields.entry(at) {
                Some((k, v)) => (fields.len(), Value::string(k.text()), Some(v.clone())),
                None => (fields.len(), Value::Null, None),
            },
            _ => unreachable!("EACH over a scalar"),
        };
        let Some(item) = item else {
            return Flow::Backtrack;
        };
        if at + 1 < len {
            let spos = self.here();
            self.push(container);
            self.push(Value::number(at as f64));
            self.save(pc, spos);
        }
        self.path_append(key, item.clone());
        self.push(item);
        Flow::Go
    }

    fn range(&mut self, var: Var, pc: usize, raising: bool) -> Flow {
        let max = self.pop();
        if raising {
            return Flow::Backtrack;
        }
        let (Some(curr), Some(limit)) = (self.local(var).as_f64(), max.as_f64()) else {
            return Flow::Raise(Raise::Error(Value::string("Range bounds must be numeric")));
        };
        if curr >= limit {
            return Flow::Backtrack;
        }
        let value = std::mem::replace(self.local(var), Value::number(curr + 1.0));
        let spos = self.here();
        self.push(max);
        self.save(pc, spos);
        self.push(value);
        Flow::Go
    }

    fn resume(&mut self, mut task: Pending, budget: &mut u64) -> Option<Result<Value, Fault>> {
        let result = task.run(budget, self.limits);
        if result.is_none() {
            self.pending = Some(task);
        } else {
            if result.as_ref().is_some_and(Result::is_ok) {
                if let Pending::Message(messaging) = &mut task {
                    if let Some(message) = messaging.message() {
                        self.host.queue(message);
                    }
                    if self.host.queued >= crate::PIECE {
                        *budget = 0;
                    }
                }
            }
            self.retired.push(task);
        }
        result
    }

    fn getpath(&mut self, args: &[Value]) -> Result<Value, Fault> {
        let path = args.get(1).unwrap_or(&Value::Null);
        let input = &args[0];
        let found = builtin::getpath(input, path)?;
        if !self.tracking() || !input.identical(&self.value_at_path) {
            return Ok(found);
        }
        if let Value::Array(items) = &mut self.path {
            match path {
                Value::Array(more) => Arc::make_mut(items).extend(more.iter().cloned()),
                other => Arc::make_mut(items).push(other.clone()),
            }
        }
        self.value_at_path = found.clone();
        Ok(found)
    }

    fn call(&mut self, callee: ClosureRef, args: &[ClosureRef], tail: bool) {
        let input = self.pop();
        let callee = self.closure(callee);
        let closures: Vec<Closure> = args.iter().map(|at| self.closure(*at)).collect();
        let (mut retaddr, mut retdata) = (Some(self.pc), self.stk_top);
        if tail {
            let frame = self.arena.frame(self.curr_frame);
            (retaddr, retdata) = (frame.retaddr, frame.retdata);
            self.frame_pop();
        }
        let nlocals = self.program.bytecodes[callee.bc].nlocals;
        self.curr_frame = self.arena.push(
            self.curr_frame,
            Block::Frame(Frame {
                bc: callee.bc,
                env: callee.env,
                retdata,
                retaddr,
                _charge: Charge::open(
                    nlocals * std::mem::size_of::<Value>()
                        + closures.capacity() * std::mem::size_of::<Closure>(),
                ),
                closures,
                locals: vec![Value::Null; nlocals],
            }),
        );
        self.pc = 0;
        self.push(input);
    }
}
