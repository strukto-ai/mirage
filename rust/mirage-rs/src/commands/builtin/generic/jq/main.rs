// Adapted from jq 1.8.2 (MIT), src/main.c and src/util.c. See licenses/third_party/jq.txt.

use std::collections::VecDeque;
use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::{Stream, StreamError, constants::WORK};

use super::eval::{self, DEBUG, ERROR, Eval, Formatting, HALT, PRINT, Position, STDERR};
use super::format;
use super::link::{Linked, Links, resolve};
use super::meter::EXHAUSTED;
use super::meter::{self, Meter};
use super::parse::{Scanned, Scanner};
use super::unicode::{Bytes, DecodeCursor};
use super::value::{List, Value};

/// jq's exit status for an option it refuses and a binding it cannot
/// read.
pub(super) const ERROR_SYSTEM: i32 = 2;

/// The most bytes one read of jq's input reader takes (util.c): fgets
/// into a 4096-byte buffer, less the four bytes it keeps for UTF-8 and
/// the NUL. A read stops after a newline, and one that ends inside a
/// character reads on to the end of it.
const READ_CHUNK: usize = 4091;

/// What one `drain` does before it hands control back: the bytes it moves
/// through the reader, the scanner's own count of its work, and the steps
/// of the runs.
const SLICE: usize = 4 * WORK;

/// The share of a slice one run costs beside its steps, so a stream of small
/// documents still hands control back every thousand or so.
const RUN: usize = 64;

/// The documents a `drain` that wrote to stderr runs before it hands that
/// over, so what the ones after them print does not reach stdout first.
const SPOKEN: usize = 8;

/// What jq's process() answers for one run (main.c): the last output was
/// not false or null, it was, there was none, and an error no `try`
/// caught ended the run.
const OK: f64 = 0.0;
const OK_NULL_KIND: f64 = -1.0;
const OK_NO_OUTPUT: f64 = -4.0;
const ERROR_UNKNOWN: f64 = 5.0;

/// One invocation as the hosts and the option loop (options.rs) give it.
#[derive(Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Config {
    pub(super) program: String,
    /// The `--arg`, `--argjson`, `--rawfile` and `--slurpfile` bindings
    /// as name and JSON text, in the order they were bound, which
    /// `$ARGS.named` lists them in.
    pub(super) named: Vec<(String, String)>,
    /// The JSON text of each `$ARGS.positional` value.
    pub(super) positional: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) env: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) zone: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) prog_origin: Option<String>,
    /// The working directory, which a relative `-L` is read against.
    pub(super) cwd: Option<String>,
    pub(super) library_paths: Vec<String>,
    pub(super) links: Links,
    /// What the linker found for the program's imports.
    pub(super) linked: Option<Linked>,
    /// The bytes jq may hold, the workspace's room; None for jq_eval's
    /// own limit, which a run reports as its error instead.
    #[serde(
        skip_serializing_if = "Option::is_none",
        deserialize_with = "crate::saturating_usize_opt"
    )]
    pub(super) memory: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) steps: Option<u64>,
    /// The inputs' names as jq's reports and `input_filename` give them,
    /// in the order they are read, one character per byte.
    #[serde(deserialize_with = "crate::latin1_list")]
    pub(super) inputs: Vec<Vec<u8>>,
    pub(super) null_input: bool,
    pub(super) raw_input: bool,
    pub(super) slurp: bool,
    pub(super) stream: bool,
    pub(super) stream_errors: bool,
    pub(super) seq: bool,
    pub(super) exit_status: bool,
    pub(super) raw_output: bool,
    pub(super) join_output: bool,
    pub(super) nul_output: bool,
    pub(super) ascii_output: bool,
    pub(super) sort_keys: bool,
    pub(super) compact: bool,
    pub(super) tab: bool,
    pub(super) indent: u8,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            program: ".".to_string(),
            named: Vec::new(),
            positional: Vec::new(),
            env: None,
            zone: None,
            prog_origin: None,
            cwd: None,
            library_paths: Vec::new(),
            links: Links::new(),
            linked: None,
            memory: None,
            steps: None,
            inputs: Vec::new(),
            null_input: false,
            raw_input: false,
            slurp: false,
            stream: false,
            stream_errors: false,
            seq: false,
            exit_status: false,
            raw_output: false,
            join_output: false,
            nul_output: false,
            ascii_output: false,
            sort_keys: false,
            compact: false,
            tab: false,
            indent: 2,
        }
    }
}

/// The host's answer to a read: the input's next bytes, its end, or why
/// it could not be opened or read, as strerror words it, and whether the
/// failure came from reading rather than opening.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ReadReply {
    kind: String,
    #[serde(default)]
    message: String,
    #[serde(default)]
    read: bool,
}

/// One input of the invocation, as jq's reader reads it.
#[derive(Default)]
struct Input {
    pending: Vec<u8>,
    start: usize,
    drained: bool,
    feof: bool,
    fresh: bool,
    failed: bool,
}

impl Input {
    fn rest(&self) -> &[u8] {
        &self.pending[self.start..]
    }

    /// The next `size` bytes, read into `piece`.
    fn take(&mut self, size: usize, mut piece: Vec<u8>) -> Vec<u8> {
        piece.clear();
        piece.extend_from_slice(&self.pending[self.start..self.start + size]);
        self.start += size;
        if self.start * 2 > self.pending.len() {
            self.pending.drain(..self.start);
            self.start = 0;
        }
        piece
    }
}

/// jq's scanner over the pieces the reader reads, a document built as a
/// value or its parse error at a time.
struct Parser {
    scanner: Scanner,
    input: Vec<u8>,
    fed: usize,
    last: bool,
    finished: bool,
}

enum Parsed {
    Value(Value),
    Error(String),
    /// It did this much work and may have more.
    Worked(usize),
    /// It needs the next piece, or has read the last.
    Empty,
}

impl Parser {
    fn new(seq: bool, streaming: bool, stream_errors: bool) -> Self {
        Self {
            scanner: if stream_errors {
                Scanner::stream_errors(seq)
            } else {
                Scanner::values(seq, streaming)
            },
            input: Vec::new(),
            fed: 0,
            last: false,
            finished: false,
        }
    }

    /// Read `piece` next; the piece it read before comes back.
    fn feed(&mut self, piece: Vec<u8>, partial: bool) -> Vec<u8> {
        self.fed = 0;
        self.last = !partial;
        std::mem::replace(&mut self.input, piece)
    }

    fn next(&mut self) -> Result<Parsed, StreamError> {
        match self.scanner.take() {
            Some(Scanned::Value(value)) => {
                // A --stream-errors event drops the rest of the piece.
                if self.scanner.dropped() {
                    self.fed = self.input.len();
                }
                return Ok(Parsed::Value(value));
            }
            Some(Scanned::Error(message)) => return Ok(Parsed::Error(message)),
            None => {}
        }
        if self.scanner.busy() {
            self.scanner.drain(&mut Vec::new())?;
            return Ok(Parsed::Worked(self.scanner.worked()));
        }
        if self.fed < self.input.len() {
            let stop = (self.fed + WORK).min(self.input.len());
            self.scanner
                .feed(&self.input[self.fed..stop], &mut Vec::new())?;
            self.fed = stop;
            return Ok(Parsed::Worked(self.scanner.worked()));
        }
        if self.last && !self.finished {
            self.finished = true;
            self.scanner.finish(&mut Vec::new())?;
            return Ok(Parsed::Worked(self.scanner.worked()));
        }
        Ok(Parsed::Empty)
    }

    fn discard(&mut self) {
        self.input = Vec::new();
        let _ = self.scanner.begin(br#"{"discard":true}"#);
    }
}

enum Slurp {
    Json(List),
    Raw(String),
}

/// What the reader has next: a document, the parse error that stops it,
/// the end of the stream, a wait on the host for the next bytes of an
/// input, or a slice of work spent.
enum Read {
    Value(Value),
    Error(String),
    End,
    Wait(usize),
    Working,
}

/// The next piece of jq's read_more, or a wait on the host for an
/// input's bytes.
enum Piece {
    Got(Vec<u8>, bool),
    Wait(usize),
}

/// jq's input reader (util.c) over every input of an invocation.
///
/// One scanner reads all of them, one after another, so a value can run
/// on from one input into the next the way it does in jq (`1` then `2`
/// read as `12`), and a parse error counts its lines across the inputs.
/// The scanner is fed the pieces jq's fgets reads, so the position a run
/// reports, the input's name and the lines read of it, is jq's. Under -R
/// the pieces make up the lines, which also run on from one input into
/// the next when one lacks its final newline.
///
/// An input is opened when the reader reaches it, and one that cannot be
/// opened or read is reported in the words of jq's reader, counted, and
/// the reader moves on to the next.
struct Reader {
    names: Vec<Vec<u8>>,
    opened: usize,
    input: Option<Input>,
    name: Option<String>,
    /// The input's name as a value, made once for every document read of it.
    filename: Value,
    line: u64,
    failures: usize,
    parser: Option<Parser>,
    /// The buffer the next piece is read into, the last one read.
    spare: Vec<u8>,
    json_eof: bool,
    slurp: Option<Slurp>,
    /// The bytes of raw text read into memory: a line the pieces read of
    /// it, a slurp the whole input. A JSON value is charged to the run's
    /// meter as it is built.
    held: usize,
    memory: Option<usize>,
    raw_line: Option<String>,
}

impl Reader {
    fn new(config: &Config) -> Self {
        let parser = (!config.raw_input)
            .then(|| Parser::new(config.seq, config.stream, config.stream_errors));
        let slurp = config.slurp.then(|| {
            if config.raw_input {
                Slurp::Raw(String::new())
            } else {
                Slurp::Json(List::default())
            }
        });
        Self {
            names: config.inputs.clone(),
            opened: 0,
            input: None,
            name: None,
            filename: Value::Null,
            line: 0,
            failures: 0,
            parser,
            spare: Vec::new(),
            json_eof: false,
            slurp,
            held: 0,
            memory: config.memory,
            raw_line: None,
        }
    }

    /// Where the reader stands as jq's error reports word it.
    fn position(&self) -> String {
        match &self.name {
            None => "<unknown>".to_string(),
            Some(name) => format!("{name}:{}", self.line),
        }
    }

    /// Where the reader stands as jq_eval takes it: the input it reads
    /// and the lines read of it.
    fn place(&self) -> Position {
        Position {
            filename: self.filename.clone(),
            line: self.line as f64,
        }
    }

    fn check(&self, size: usize) -> Result<(), StreamError> {
        match self.memory {
            Some(memory) if size > memory => Err(StreamError::new(EXHAUSTED)),
            _ => Ok(()),
        }
    }

    fn count(&mut self, size: usize) -> Result<(), StreamError> {
        self.held += size;
        self.check(self.held)
    }

    /// The next value of the stream (jq_util_input_next_input). Under -s
    /// the one value is the whole stream; a parse error comes back
    /// instead of it.
    fn next(&mut self, budget: &mut usize) -> Result<Read, StreamError> {
        if self.parser.is_none() {
            return self.next_line(budget);
        }
        loop {
            if *budget == 0 {
                return Ok(Read::Working);
            }
            match self.parser.as_mut().expect("a JSON reader").next()? {
                Parsed::Error(message) => return Ok(Read::Error(message)),
                Parsed::Value(value) => {
                    let Some(Slurp::Json(items)) = &mut self.slurp else {
                        return Ok(Read::Value(value));
                    };
                    items.push(value);
                    continue;
                }
                Parsed::Worked(work) => {
                    *budget = budget.saturating_sub(work);
                    continue;
                }
                Parsed::Empty => {}
            }
            if self.json_eof {
                break;
            }
            let (piece, last) = match self.read_more() {
                Piece::Wait(index) => return Ok(Read::Wait(index)),
                Piece::Got(piece, last) => (piece, last),
            };
            self.json_eof = last;
            *budget = budget.saturating_sub(piece.len());
            self.spare = self
                .parser
                .as_mut()
                .expect("a JSON reader")
                .feed(piece, !last);
        }
        Ok(self.take_slurped())
    }

    fn next_line(&mut self, budget: &mut usize) -> Result<Read, StreamError> {
        loop {
            if *budget == 0 {
                return Ok(Read::Working);
            }
            let (piece, last) = match self.read_more() {
                Piece::Wait(index) => return Ok(Read::Wait(index)),
                Piece::Got(piece, last) => (piece, last),
            };
            *budget = budget.saturating_sub(piece.len().max(1));
            if !piece.is_empty() {
                self.count(piece.len())?;
                if let Some(Slurp::Raw(text)) = &mut self.slurp {
                    text.push_str(&decode(&piece));
                } else if piece.ends_with(b"\n") {
                    self.held = 0;
                    let mut line = self.raw_line.take().unwrap_or_default();
                    line.push_str(&decode(&piece[..piece.len() - 1]));
                    self.spare = piece;
                    return Ok(Read::Value(Value::string(line)));
                } else {
                    self.raw_line
                        .get_or_insert_with(String::new)
                        .push_str(&decode(&piece));
                }
            }
            self.spare = piece;
            if last {
                break;
            }
        }
        if self.slurp.is_some() {
            return Ok(self.take_slurped());
        }
        Ok(match self.raw_line.take() {
            None => Read::End,
            Some(line) => Read::Value(Value::string(line)),
        })
    }

    fn take_slurped(&mut self) -> Read {
        match self.slurp.take() {
            None => Read::End,
            Some(Slurp::Raw(text)) => Read::Value(Value::string(text)),
            Some(Slurp::Json(items)) => Read::Value(Value::Array(Arc::new(items))),
        }
    }

    /// jq's read_more: the next piece of the input, and whether the stream
    /// is used up, which a piece comes back empty for.
    fn read_more(&mut self) -> Piece {
        if self.input.as_ref().is_none_or(|input| input.feof) {
            self.input = None;
            if self.opened < self.names.len() {
                let name = String::from_utf8_lossy(&self.names[self.opened]);
                self.filename = Value::string(name.as_ref());
                self.name = Some(name.into_owned());
                self.opened += 1;
                self.line = 0;
                self.input = Some(Input {
                    fresh: true,
                    ..Input::default()
                });
            }
        }
        let piece = match &mut self.input {
            None => Vec::new(),
            Some(input) => match read_piece(input, &mut self.line, &mut self.spare) {
                Some(piece) => piece,
                None => return Piece::Wait(self.opened - 1),
            },
        };
        let last = self.opened == self.names.len() && self.input.is_none();
        Piece::Got(piece, last)
    }

    /// Take the host's answer to a read of the current input: its next
    /// bytes, its end, or a failure, which is reported in the words of
    /// jq's reader (fopen's names the input, a failed read is the bare
    /// strerror). The input ends there, and the line fgets was reading
    /// when it failed is lost with it.
    fn supply(
        &mut self,
        reply: ReadReply,
        data: &[u8],
        stderr: &mut Vec<u8>,
    ) -> Result<(), StreamError> {
        let input = self
            .input
            .as_mut()
            .ok_or_else(|| StreamError::new("jq: no input is being read"))?;
        match reply.kind.as_str() {
            "data" => {
                input.pending.extend_from_slice(data);
                input.fresh = input.fresh && data.is_empty();
            }
            "end" => input.drained = true,
            "error" => {
                stderr.extend_from_slice(b"jq: error: ");
                if input.fresh && !reply.read {
                    stderr.extend_from_slice(b"Could not open file ");
                    stderr.extend_from_slice(&self.names[self.opened - 1]);
                    stderr.extend_from_slice(b": ");
                }
                stderr.extend_from_slice(format!("{}\n", reply.message).as_bytes());
                self.failures += 1;
                input.failed = true;
                input.drained = true;
            }
            other => return Err(StreamError::new(format!("jq: unknown read reply {other}"))),
        }
        Ok(())
    }

    fn discard(&mut self) {
        self.input = None;
        self.raw_line = None;
        let slurped = self.slurp.take();
        if let Some(parser) = &mut self.parser {
            parser.discard();
            if let Some(Slurp::Json(items)) = slurped {
                parser.scanner.retire(Value::Array(Arc::new(items)));
            }
        }
    }

    fn retiring(&self) -> bool {
        self.parser
            .as_ref()
            .is_some_and(|parser| parser.scanner.busy())
    }

    fn retire(&mut self) {
        if let Some(parser) = &mut self.parser {
            let _ = parser.scanner.drain(&mut Vec::new());
        }
    }

    /// Leave a document the loop gives up to be freed a node a step.
    fn abandon(&mut self, value: Value) {
        if let Some(parser) = &mut self.parser {
            parser.scanner.retire(value);
        }
    }
}

/// One fgets of jq's reader: up to and including a newline, or
/// READ_CHUNK bytes read on to the end of a character, or what is left
/// once the input has ended; None while it waits on more bytes.
/// The next piece of `input`, read into `spare`.
fn read_piece(input: &mut Input, line: &mut u64, spare: &mut Vec<u8>) -> Option<Vec<u8>> {
    let rest = input.rest();
    let window = &rest[..rest.len().min(READ_CHUNK)];
    if let Some(newline) = memchr::memchr(b'\n', window) {
        *line += 1;
        return Some(input.take(newline + 1, std::mem::take(spare)));
    }
    if rest.len() >= READ_CHUNK {
        let missing = utf8_missing(&rest[..READ_CHUNK]);
        let more = rest.len() - READ_CHUNK;
        if missing > more && !input.drained {
            return None;
        }
        return Some(input.take(READ_CHUNK + missing.min(more), std::mem::take(spare)));
    }
    if input.drained {
        let size = rest.len();
        let piece = input.take(size, std::mem::take(spare));
        input.feof = true;
        return Some(if input.failed { Vec::new() } else { piece });
    }
    None
}

/// The bytes needed to finish a reader piece's last UTF-8 character.
fn utf8_missing(piece: &[u8]) -> usize {
    let mut at = piece.len() - 1;
    if at == 0 {
        return 0;
    }
    let mut seen = 1;
    while (0x80..0xC0).contains(&piece[at]) {
        if at == 0 {
            break;
        }
        at -= 1;
        seen += 1;
    }
    let length: usize = match piece[at] {
        0x00..0x80 => 1,
        0xC2..0xE0 => 2,
        0xE0..0xF0 => 3,
        0xF0..=0xF4 => 4,
        _ => 0,
    };
    length.saturating_sub(seen)
}

/// Raw bytes as text, by jq's rules for malformed sequences.
fn decode(bytes: &[u8]) -> String {
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_string();
    }
    let mut held = Bytes::default();
    held.extend(bytes);
    let mut out = Vec::with_capacity(bytes.len() + 2);
    let mut budget = usize::MAX;
    DecodeCursor::default().write(&mut held, &mut out, usize::MAX, &mut budget);
    String::from_utf8(out).expect("the decoder writes UTF-8")
}

/// How a run ended early: an error no `try` caught (its text, whether it
/// is a string), or a halt (its message, whether that is a string, and
/// its exit code).
enum Stop {
    Error(String, bool),
    Halt(Option<String>, bool, Option<f64>),
}

#[derive(Deserialize)]
struct HaltFrame {
    message: Option<String>,
    string: bool,
    code: Option<f64>,
}

/// A line `debug` or `stderr` wrote, in order: `debug`'s goes through
/// jq's dumper first.
enum Message {
    Debug(Box<Formatting>),
    Text(Vec<u8>),
}

#[derive(Clone, Copy, PartialEq)]
enum Task {
    /// The main loop reads its next document.
    Next,
    /// A run is going.
    Run,
    /// A run's `input` waits on the reader.
    Input,
    /// The loop has ended.
    Done,
}

#[derive(Clone, Copy, PartialEq)]
enum Ask {
    Read(usize),
    Now,
}

/// jq's main loop (main.c) over an invocation's input stream.
///
/// Each document runs as soon as the reader parses it, and its outputs
/// print as the run makes them. A run's error is reported and the next
/// document runs; a halt ends the loop; a parse error is reported with
/// status 5 and ends it, except under --seq, which reports it and reads
/// on. Under -n the program runs once, on null. Its `input` and `inputs`
/// take each document from the reader when they ask for it, as jq's
/// input callback does, so the next run starts after the documents the
/// program consumed, and `debug` and `stderr` lines go to stderr in the
/// order they were written, before the run's own report.
///
/// An input that cannot be opened or read is reported when the reader
/// reaches it, and the reader goes on to the next. The loop checks for
/// such a failure before each document it reads, so it stops after the
/// run of the document the failing read went on to, and the exit status
/// is 2 whatever the runs answered.
///
/// `drain` writes what the runs print. The stream asks the host for
/// `{"op": "read", "input": i}`, answered with `{"kind": "data"}` and the
/// input's next bytes, `{"kind": "end"}`, or `{"kind": "error",
/// "message": strerror, "read": bool}`, and for `{"op": "now"}`, answered
/// as jq_eval takes it. Once it is done, `status` is jq's exit status and
/// `take_stderr` what it wrote to stderr.
struct Main {
    eval: Box<Eval>,
    /// The run's meter, which each document is charged to as the reader
    /// builds it.
    meter: Arc<Meter>,
    reader: Reader,
    debug: format::Config,
    null_input: bool,
    seq: bool,
    exit_status: bool,
    memory: Option<usize>,
    task: Task,
    asking: Option<Ask>,
    taken: bool,
    wire: Vec<u8>,
    messages: VecDeque<Message>,
    /// What runs printed behind a queued message, which goes out once the
    /// message has.
    held: Vec<u8>,
    stop: Option<Stop>,
    printed: bool,
    falsy: bool,
    ran: bool,
    /// Whether the loop is in the middle of reading a document, which a
    /// failed input stops only once it is read.
    reading: bool,
    /// The runs that ended in this `drain`.
    settled: usize,
    ret: f64,
    last_result: i8,
    stderr: Vec<u8>,
    status: i32,
    cancelled: bool,
}

/// Compile the configured program. A program jq itself refuses is
/// refused with jq's report, whose last line is its `jq: N compile
/// error(s)` count.
pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let config: Config = crate::parse_config(config)?;
    let print = serde_json::json!({
        "raw_output": config.raw_output || config.join_output || config.nul_output,
        "join_output": config.join_output,
        "nul_output": config.nul_output,
        "compact": config.compact,
        "ascii_output": config.ascii_output,
        "sort_keys": config.sort_keys,
        "tab": config.tab,
        "indent": config.indent,
        "seq": config.seq,
    });
    // jq's debug callback prints compactly, with -S and -a but none of
    // the layout or raw options (main.c's dumpopts less pretty).
    let debug = serde_json::json!({
        "compact": true,
        "ascii_output": config.ascii_output,
        "sort_keys": config.sort_keys,
        "indent": config.indent,
    });
    let cwd = config.cwd.as_deref().unwrap_or("/");
    let search_list = (!config.library_paths.is_empty()).then(|| {
        let links = &config.links;
        let resolved = config
            .library_paths
            .iter()
            .map(|path| resolve(links, cwd, path));
        resolved.collect::<Vec<String>>()
    });
    let mut eval_config = serde_json::json!({
        "program": config.program,
        "named": config.named,
        "positional": config.positional,
        "env": config.env,
        "zone": config.zone,
        "prog_origin": config.prog_origin,
        "search_list": search_list,
        "linked": config.linked,
        "print": print,
    });
    if let Some(memory) = config.memory {
        eval_config["memory"] = memory.into();
    }
    if let Some(steps) = config.steps {
        eval_config["steps"] = steps.into();
    }
    let eval = Box::new(eval::compile(eval_config.to_string().as_bytes())?);
    let meter = eval.meter();
    let _metered = meter::install(&meter);
    Ok(Box::new(Main {
        eval,
        reader: Reader::new(&config),
        meter: Arc::clone(&meter),
        debug: serde_json::from_value(debug)
            .map_err(|e| StreamError::new(format!("bad jq debug options: {e}")))?,
        null_input: config.null_input,
        seq: config.seq,
        exit_status: config.exit_status,
        memory: config.memory,
        task: Task::Next,
        asking: None,
        taken: false,
        wire: Vec::new(),
        messages: VecDeque::new(),
        held: Vec::new(),
        stop: None,
        printed: false,
        falsy: false,
        ran: false,
        reading: false,
        settled: 0,
        ret: OK_NO_OUTPUT,
        last_result: -1,
        stderr: Vec::new(),
        status: 0,
        cancelled: false,
    }))
}

impl Main {
    /// Start a run on one document, from where the reader stands.
    fn start(&mut self, input: Value, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.eval
            .start(self.reader.place(), input, &mut self.wire)?;
        self.task = Task::Run;
        self.frames(out)
    }

    /// Fold what jq_eval wrote into the invocation: printed bytes to
    /// stdout, `debug` and `stderr` lines queued in order, and how the run
    /// stopped.
    fn frames(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let wire = std::mem::take(&mut self.wire);
        let mut at = 0;
        while at < wire.len() {
            let tag = wire[at];
            let size =
                u32::from_le_bytes(wire[at + 1..at + 5].try_into().expect("4 bytes")) as usize;
            let payload = &wire[at + 5..at + 5 + size];
            at += 5 + size;
            match tag {
                PRINT => {
                    // What a run prints after a line `debug` or `stderr`
                    // wrote waits for that line to reach stderr, so a
                    // reader that stops at the output leaves it reported.
                    if self.messages.is_empty() {
                        out.extend_from_slice(&payload[1..]);
                    } else {
                        self.held.extend_from_slice(&payload[1..]);
                    }
                    self.printed = true;
                    self.falsy = payload[0] == 1;
                }
                DEBUG => {
                    let text = String::from_utf8_lossy(payload).into_owned();
                    self.messages
                        .push_back(Message::Debug(Box::new(Formatting::begin(
                            &self.debug,
                            text,
                            false,
                        ))));
                }
                STDERR => self.messages.push_back(Message::Text(payload.to_vec())),
                ERROR => {
                    let text = String::from_utf8_lossy(&payload[1..]).into_owned();
                    if self
                        .memory
                        .is_some_and(|memory| text == eval::memory_report(memory))
                    {
                        self.flush(out)?;
                        return Err(StreamError::new(EXHAUSTED));
                    }
                    self.stop = Some(Stop::Error(text, payload[0] & 1 != 0));
                }
                HALT => {
                    let halt: HaltFrame = serde_json::from_slice(payload)
                        .map_err(|e| StreamError::new(format!("bad jq halt: {e}")))?;
                    self.stop = Some(Stop::Halt(halt.message, halt.string, halt.code));
                }
                other => return Err(StreamError::new(format!("unknown jq_eval frame {other}"))),
            }
        }
        self.wire = wire;
        self.wire.clear();
        Ok(())
    }

    /// Print the next queued message a bounded slice at a time: None when
    /// none waits, else whether it was printed whole.
    fn message(&mut self) -> Result<Option<bool>, StreamError> {
        let Some(message) = self.messages.front_mut() else {
            return Ok(None);
        };
        match message {
            Message::Text(text) => self.stderr.append(text),
            Message::Debug(formatting) => {
                let mut budget = meter::STEPS;
                let printed = formatting.run(&mut budget);
                formatting.take(&mut self.stderr);
                match printed {
                    None => return Ok(Some(false)),
                    Some(result) => result?,
                }
            }
        }
        self.messages.pop_front();
        Ok(Some(true))
    }

    /// Write every queued message whole, then the stdout held behind them,
    /// for a stream that ends here.
    fn flush(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        while let Some(message) = self.messages.pop_front() {
            match message {
                Message::Text(mut text) => self.stderr.append(&mut text),
                Message::Debug(mut formatting) => {
                    let mut budget = u64::MAX;
                    let printed = formatting.run(&mut budget);
                    formatting.take(&mut self.stderr);
                    if let Some(Err(refusal)) = printed {
                        return Err(refusal);
                    }
                }
            }
        }
        out.append(&mut self.held);
        Ok(())
    }

    /// One bounded unit of the loop's work; whether the slice has room for
    /// another: a run that needs more than one drain of jq_eval hands
    /// control back after each, and one that ends lets the next document
    /// start in the same slice.
    fn step(&mut self, out: &mut Vec<u8>, budget: &mut usize) -> Result<bool, StreamError> {
        if let Some(printed) = self.message()? {
            if self.messages.is_empty() {
                out.append(&mut self.held);
            }
            return Ok(printed);
        }
        match self.task {
            Task::Next if self.null_input && !self.ran => {
                self.ran = true;
                self.start(Value::Null, out)?;
            }
            Task::Next if !self.reading && self.reader.failures > 0 => self.end(),
            Task::Next | Task::Input => self.read(out, budget)?,
            Task::Run if self.eval.busy() => {
                self.eval.drain(&mut self.wire)?;
                self.frames(out)?;
                *budget = budget.saturating_sub(RUN.saturating_add(self.eval.worked()));
                return Ok(!self.eval.ran_out());
            }
            Task::Run => match self.eval.request(&mut Vec::new()) {
                Some(header) if header == br#"{"op":"now"}"# => {
                    self.asking = Some(Ask::Now);
                    self.taken = false;
                }
                Some(_) => self.task = Task::Input,
                None => self.settle(),
            },
            Task::Done => return Ok(false),
        }
        Ok(true)
    }

    /// Fold the run that ended into the invocation: its answer toward the
    /// exit status, and its report when it stopped early. A halt ends the
    /// invocation.
    fn settle(&mut self) {
        let status = match &self.stop {
            Some(Stop::Halt(_, _, code)) => code.map_or(OK, f64::trunc),
            Some(Stop::Error(..)) => ERROR_UNKNOWN,
            None if !self.printed => OK_NO_OUTPUT,
            None if self.falsy => OK_NULL_KIND,
            None => OK,
        };
        self.record(status);
        let halted = matches!(self.stop, Some(Stop::Halt(..)));
        match self.stop.take() {
            Some(Stop::Error(text, true)) => {
                let text = text.split('\0').next().unwrap_or_default();
                let report = format!("jq: error (at {}): {text}\n", self.reader.position());
                self.stderr.extend_from_slice(report.as_bytes());
            }
            Some(Stop::Error(text, false)) => {
                let report = format!(
                    "jq: error (at {}) (not a string): {text}\n",
                    self.reader.position()
                );
                self.stderr.extend_from_slice(report.as_bytes());
            }
            Some(Stop::Halt(Some(message), string, _)) => {
                self.stderr.extend_from_slice(message.as_bytes());
                if !string {
                    self.stderr.push(b'\n');
                }
            }
            Some(Stop::Halt(None, ..)) | None => {}
        }
        self.printed = false;
        self.falsy = false;
        self.settled += 1;
        if halted || self.null_input {
            self.end();
        } else {
            self.task = Task::Next;
        }
    }

    /// Count one run's answer: only the last counts, unless it printed
    /// nothing, when -e looks back to the last value any run printed.
    fn record(&mut self, status: f64) {
        self.ret = status;
        if status <= 0.0 && status != OK_NO_OUTPUT {
            self.last_result = if status == OK_NULL_KIND { 0 } else { 1 };
        }
    }

    /// End the loop and settle the exit status as jq's main does.
    fn end(&mut self) {
        self.task = Task::Done;
        if self.reader.failures > 0 {
            self.status = ERROR_SYSTEM;
            return;
        }
        let code = if !self.exit_status {
            self.ret.max(0.0)
        } else if self.ret != OK_NO_OUTPUT {
            self.ret.abs()
        } else {
            match self.last_result {
                -1 => 4.0,
                0 => 1.0,
                _ => 0.0,
            }
        };
        self.status = code.rem_euclid(256.0) as i32;
    }

    /// Answer the run's `input` with the reader's next document, the end
    /// of the stream, or its parse error, and where the reader stands
    /// after it.
    fn answer(&mut self, read: Read, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let reply = |kind: &str| {
            serde_json::json!({ "kind": kind, "filename": self.reader.name, "line": self.reader.line })
                .to_string()
        };
        match read {
            Read::Value(value) => {
                self.eval
                    .answer(self.reader.place(), value, &mut self.wire)?;
            }
            Read::Error(message) => {
                let reply = reply("error");
                self.eval
                    .respond(reply.as_bytes(), message.as_bytes(), &mut self.wire)?;
            }
            Read::End => {
                let reply = reply("end");
                self.eval.respond(reply.as_bytes(), b"", &mut self.wire)?;
            }
            Read::Wait(_) | Read::Working => unreachable!("an answer the reader has"),
        }
        self.task = Task::Run;
        self.frames(out)
    }

    /// Read on toward the next document. A document starts the meter
    /// afresh, as jq_eval does each run; one that takes it past the
    /// workspace's room ends the stream.
    fn read(&mut self, out: &mut Vec<u8>, budget: &mut usize) -> Result<(), StreamError> {
        if self.task == Task::Next && !self.reading {
            self.meter.reset();
        }
        let read = self.reader.next(budget)?;
        if self.memory.is_some() && self.meter.exceeded() {
            if let Read::Value(value) = read {
                self.reader.abandon(value);
            }
            self.flush(out)?;
            return Err(StreamError::new(EXHAUSTED));
        }
        self.reading = matches!(read, Read::Working | Read::Wait(_));
        match (self.task, read) {
            (_, Read::Working) => {}
            (_, Read::Wait(index)) => {
                self.asking = Some(Ask::Read(index));
                self.taken = false;
            }
            (Task::Input, read) => self.answer(read, out)?,
            (_, Read::Value(value)) => self.start(value, out)?,
            (_, Read::Error(message)) => {
                let kind = if self.seq {
                    "ignoring parse error"
                } else {
                    "parse error"
                };
                let report = format!("jq: {kind}: {message}\n");
                self.stderr.extend_from_slice(report.as_bytes());
                if !self.seq {
                    self.record(ERROR_UNKNOWN);
                    self.end();
                }
            }
            (_, Read::End) => self.end(),
        }
        Ok(())
    }
}

impl Stream for Main {
    fn feed(&mut self, _input: &[u8], _out: &mut Vec<u8>) -> Result<(), StreamError> {
        Err(StreamError::new("jq reads its inputs through requests"))
    }

    fn finish(&mut self, _out: &mut Vec<u8>) -> Result<(), StreamError> {
        Ok(())
    }

    fn busy(&self) -> bool {
        if self.cancelled {
            return self.eval.busy() || self.reader.retiring();
        }
        (self.task != Task::Done || !self.messages.is_empty()) && self.asking.is_none()
    }

    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        let _metered = meter::install(&self.meter);
        if self.cancelled {
            if self.eval.busy() {
                self.eval.drain(&mut Vec::new())?;
            } else {
                self.reader.retire();
            }
            return Ok(());
        }
        let start = out.len();
        let mut budget = SLICE;
        self.settled = 0;
        while self.busy()
            && budget > 0
            && out.len() - start < crate::PIECE
            && !(self.has_stderr() && self.settled >= SPOKEN)
        {
            if !self.step(out, &mut budget)? {
                break;
            }
        }
        Ok(())
    }

    fn cancel(&mut self) -> bool {
        let _metered = meter::install(&self.meter);
        self.eval.cancel();
        self.reader.discard();
        self.messages.clear();
        self.held = Vec::new();
        self.asking = None;
        self.task = Task::Done;
        self.cancelled = true;
        true
    }

    fn status(&self) -> i32 {
        self.status
    }

    fn has_stderr(&self) -> bool {
        !self.stderr.is_empty()
    }

    fn take_stderr(&mut self, err: &mut Vec<u8>) {
        err.append(&mut self.stderr);
    }

    fn request(&mut self, _data: &mut Vec<u8>) -> Option<Vec<u8>> {
        if self.taken {
            return None;
        }
        let header = match self.asking? {
            Ask::Read(input) => serde_json::json!({ "op": "read", "input": input }),
            Ask::Now => serde_json::json!({ "op": "now" }),
        };
        self.taken = true;
        Some(header.to_string().into_bytes())
    }

    fn respond(&mut self, reply: &[u8], data: &[u8], out: &mut Vec<u8>) -> Result<(), StreamError> {
        let asked = self
            .asking
            .filter(|_| self.taken)
            .ok_or_else(|| StreamError::new("jq: the host answered no request"))?;
        self.asking = None;
        self.taken = false;
        match asked {
            Ask::Read(_) => {
                let reply: ReadReply = crate::parse_config(reply)?;
                self.reader.supply(reply, data, &mut self.stderr)
            }
            Ask::Now => {
                self.eval.respond(reply, data, &mut self.wire)?;
                self.frames(out)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One input as the host serves it: its bytes, a file that cannot be
    /// opened, or one whose bytes fail to read after `.0`.
    enum Source {
        Bytes(&'static [u8]),
        Missing,
        Fails(&'static [u8], &'static str),
    }

    struct Ran {
        out: String,
        err: String,
        status: i32,
        reads: usize,
    }

    fn config(program: &str, inputs: usize, options: serde_json::Value) -> serde_json::Value {
        let mut config = serde_json::json!({
            "program": program,
            "compact": true,
            "inputs": (0..inputs).map(|i| format!("f{i}.json")).collect::<Vec<_>>(),
        });
        for (key, value) in options.as_object().expect("options") {
            config[key] = value.clone();
        }
        config
    }

    fn run_with(config: serde_json::Value, sources: &[Source], size: usize) -> Ran {
        let mut stream = open(config.to_string().as_bytes()).expect("compiles");
        let mut out = Vec::new();
        let mut offsets = vec![0; sources.len()];
        let mut reads = 0;
        loop {
            while stream.busy() {
                stream.drain(&mut out).expect("runs");
            }
            let Some(header) = stream.request(&mut Vec::new()) else {
                break;
            };
            let header: serde_json::Value = serde_json::from_slice(&header).unwrap();
            if header["op"] == "now" {
                stream
                    .respond(br#"{"kind":"now","now":0}"#, b"", &mut out)
                    .unwrap();
                continue;
            }
            reads += 1;
            let index = header["input"].as_u64().unwrap() as usize;
            let (data, failure) = match &sources[index] {
                Source::Bytes(data) => (*data, None),
                Source::Missing => (
                    &b""[..],
                    Some(r#"{"kind":"error","message":"No such file or directory"}"#),
                ),
                Source::Fails(data, reply) => (*data, Some(*reply)),
            };
            let at = offsets[index];
            if at < data.len() {
                let stop = (at + size).min(data.len());
                offsets[index] = stop;
                stream
                    .respond(br#"{"kind":"data"}"#, &data[at..stop], &mut out)
                    .unwrap();
            } else {
                let reply = failure.unwrap_or(r#"{"kind":"end"}"#);
                stream.respond(reply.as_bytes(), b"", &mut out).unwrap();
            }
        }
        let mut err = Vec::new();
        stream.take_stderr(&mut err);
        Ran {
            out: String::from_utf8(out).unwrap(),
            err: crate::stream::byte_text(&err),
            status: stream.status(),
            reads,
        }
    }

    fn run(program: &str, sources: &[Source], options: serde_json::Value) -> Ran {
        run_with(config(program, sources.len(), options), sources, 1 << 20)
    }

    fn lines(ran: &Ran) -> Vec<&str> {
        ran.out.lines().collect()
    }

    const PLACED: &str = "[., input_filename, input_line_number]";

    fn events(text: &'static [u8], options: serde_json::Value) -> Vec<String> {
        let mut all = serde_json::json!({ "stream": true, "stream_errors": true });
        for (key, value) in options.as_object().expect("options") {
            all[key] = value.clone();
        }
        let ran = run(".", &[Source::Bytes(text)], all);
        assert_eq!((ran.err.as_str(), ran.status), ("", 0));
        ran.out.lines().map(str::to_owned).collect()
    }

    #[test]
    fn a_file_name_is_raw_in_an_error_and_text_in_a_program() {
        let options = serde_json::json!({ "inputs": ["n\u{ff}", "j\u{ff}"] });
        let ran = run(
            "input_filename",
            &[Source::Missing, Source::Bytes(b"1")],
            options,
        );
        let missing = "jq: error: Could not open file n\u{ff}: No such file or directory\n";
        assert_eq!((ran.err.as_str(), ran.status), (missing, 2));
        assert_eq!(ran.out, "\"j\u{fffd}\"\n");
    }

    #[test]
    fn a_parse_error_under_stream_errors_is_one_more_event() {
        assert_eq!(
            events(b"{\"a\":[1,2,x]}\n", none()),
            [
                r#"[["a",0],1]"#,
                r#"[["a",1],2]"#,
                r#"["Invalid numeric literal at line 1, column 12",["a",2]]"#,
            ]
        );
        assert_eq!(
            events(b"[1,2", none()),
            [
                "[[0],1]",
                r#"["Unfinished JSON term at EOF at line 1, column 4",[1]]"#,
            ]
        );
    }

    #[test]
    fn stream_errors_drops_the_rest_of_the_line_and_reads_the_next() {
        assert_eq!(
            events(b"{\"a\":1,\"b\":}\n[3]\n", none()),
            [
                r#"[["a"],1]"#,
                r#"["Missing value in key:value pair at line 1, column 12",["b"]]"#,
                "[[0],3]",
                "[[0]]",
            ]
        );
        assert_eq!(
            events(b"1 2 x 3\n4\n", none()),
            [
                "[[],1]",
                "[[],2]",
                r#"["Invalid numeric literal at line 1, column 6",[]]"#,
                "[[],4]",
            ]
        );
    }

    #[test]
    fn stream_errors_slurps_the_error_with_the_events() {
        assert_eq!(
            events(b"[1,x]\n[2]\n", serde_json::json!({ "slurp": true })),
            [r#"[[[0],1],["Invalid numeric literal at line 1, column 5",[1]],[[0],2],[[0]]]"#]
        );
    }

    fn none() -> serde_json::Value {
        serde_json::json!({})
    }

    #[test]
    fn the_inputs_are_one_stream_for_one_scanner() {
        for size in [1, 3, 1 << 20] {
            let config = config(".", 2, none());
            let ran = run_with(
                config.clone(),
                &[Source::Bytes(b"1"), Source::Bytes(b"2")],
                size,
            );
            assert_eq!(ran.out, "12\n");
            let ran = run_with(config, &[Source::Bytes(b"[1,"), Source::Bytes(b"2]")], size);
            assert_eq!(ran.out, "[1,2]\n");
        }
    }

    #[test]
    fn a_value_is_placed_where_the_reader_holds_it_whole() {
        let ran = run(
            PLACED,
            &[Source::Bytes(b"1"), Source::Bytes(b" 2\n")],
            none(),
        );
        assert_eq!(lines(&ran), [r#"[1,"f1.json",1]"#, r#"[2,"f1.json",1]"#]);
        let ran = run(
            PLACED,
            &[Source::Bytes(b"1\n2\n"), Source::Bytes(b"[3,\n4]\n5")],
            none(),
        );
        assert_eq!(
            lines(&ran),
            [
                r#"[1,"f0.json",1]"#,
                r#"[2,"f0.json",2]"#,
                r#"[[3,4],"f1.json",2]"#,
                r#"[5,"f1.json",2]"#,
            ]
        );
        for size in [1, 5, 1 << 20] {
            let ran = run_with(
                config(PLACED, 1, none()),
                &[Source::Bytes(
                    b"{\n  \"a\": [\n    1\n  ]\n}\n{\"b\":3}\n\n{\"c\":4}\n",
                )],
                size,
            );
            assert_eq!(
                lines(&ran),
                [
                    r#"[{"a":[1]},"f0.json",5]"#,
                    r#"[{"b":3},"f0.json",6]"#,
                    r#"[{"c":4},"f0.json",8]"#,
                ]
            );
        }
    }

    fn counted(ran: &Ran, skip: usize, take: usize) -> (usize, usize) {
        let numbers: Vec<&str> = ran.out.lines().skip(skip).take(take).collect();
        let ones = numbers.iter().filter(|line| **line == "1").count();
        (numbers.len() - ones, ones)
    }

    #[test]
    fn a_long_line_counts_once_the_reader_holds_its_last_piece() {
        // jq 1.8.2 reads a long line 4091 bytes at a time: of 4095 values
        // on one 8190-byte line, only the last four arrive with its newline.
        let text: &'static [u8] = Box::leak(
            format!("{}\n2\n", "1 ".repeat(4095))
                .into_bytes()
                .into_boxed_slice(),
        );
        let ran = run("input_line_number", &[Source::Bytes(text)], none());
        assert_eq!(counted(&ran, 0, 4095), (4091, 4));
        // A piece that ends inside a character reads on to its end, so every
        // later piece starts a byte on.
        let text = format!("\"a{}\"  {}\n", "é".repeat(2045), "1 ".repeat(2100));
        let text: &'static [u8] = Box::leak(text.into_bytes().into_boxed_slice());
        let ran = run("input_line_number", &[Source::Bytes(text)], none());
        assert_eq!(counted(&ran, 1, 2100), (2044, 56));
    }

    #[test]
    fn a_document_is_handed_over_before_its_input_ends() {
        for (data, want) in [
            (&b"{\n  \"a\": [\n    1\n  ]\n}\n"[..], "{\"a\":[1]}\n"),
            (b"[\n  1,\n  2\n]\n{\n", "[1,2]\n"),
            (b"{\n\"a\": 1}\n", "{\"a\":1}\n"),
        ] {
            let mut stream = open(config(".", 1, none()).to_string().as_bytes()).unwrap();
            let mut out = Vec::new();
            let mut fed = false;
            loop {
                while stream.busy() {
                    stream.drain(&mut out).unwrap();
                }
                stream.request(&mut Vec::new()).expect("a read");
                if fed {
                    break;
                }
                stream
                    .respond(br#"{"kind":"data"}"#, data, &mut out)
                    .unwrap();
                fed = true;
            }
            assert_eq!(String::from_utf8(out).unwrap(), want);
            assert!(stream.cancel());
            while stream.busy() {
                stream.drain(&mut Vec::new()).unwrap();
            }
        }
    }

    #[test]
    fn a_value_keeps_the_text_it_was_read_from() {
        let ran = run(
            ".",
            &[Source::Bytes(
                b"{\"b\":1.000,\"1\":2}\n100000000000000000001 [1.10, -0] nan\n",
            )],
            none(),
        );
        assert_eq!(
            lines(&ran),
            [
                r#"{"b":1.000,"1":2}"#,
                "100000000000000000001",
                "[1.10,-0]",
                "null"
            ]
        );
        let ran = run(".", &[Source::Bytes(b"1."), Source::Bytes(b"000")], none());
        assert_eq!(ran.out, "1.000\n");
        let ran = run(
            ".",
            &[Source::Bytes(b"\xef\xbb\xbf[\"\xff\", 1.000]\n")],
            none(),
        );
        assert_eq!(ran.out, "[\"\u{fffd}\",1.000]\n");
    }

    #[test]
    fn a_parse_error_ends_the_loop_after_the_values_before_it() {
        let ran = run(
            ".",
            &[Source::Bytes(b"1\n2\n"), Source::Bytes(b"[")],
            none(),
        );
        assert_eq!(
            (ran.out.as_str(), ran.err.as_str(), ran.status),
            (
                "1\n2\n",
                "jq: parse error: Unfinished JSON term at EOF at line 3, column 1\n",
                5
            )
        );
        let ran = run(".", &[Source::Bytes(b"\xef\xbb1\n")], none());
        assert_eq!(ran.err, "jq: parse error: Malformed BOM\n");
        let ran = run(
            ".",
            &[
                Source::Bytes(b"\xef\xbb\xbf1\n"),
                Source::Bytes(b"\xef\xbb\xbf2\n"),
            ],
            none(),
        );
        assert_eq!(
            (ran.out.as_str(), ran.err.as_str()),
            (
                "1\n",
                "jq: parse error: Invalid numeric literal at line 3, column 0\n"
            )
        );
    }

    #[test]
    fn seq_reports_a_parse_error_and_reads_on() {
        let seq = serde_json::json!({ "seq": true });
        let ran = run(
            PLACED,
            &[Source::Bytes(b"\x1e1\n\x1e[1 2]\n\x1e3\n")],
            seq.clone(),
        );
        assert_eq!(ran.out, "\x1e[1,\"f0.json\",1]\n\x1e[3,\"f0.json\",3]\n");
        assert_eq!(
            ran.err,
            "jq: ignoring parse error: Expected separator between values at line 2, column 6 (need RS to resync)\n"
        );
        assert_eq!(ran.status, 0);
    }

    #[test]
    fn slurp_raw_and_stream_read_the_whole_stream() {
        let slurp = serde_json::json!({ "slurp": true });
        let ran = run(
            ".",
            &[Source::Bytes(b"{\"a\":1}"), Source::Bytes(b" {\"b\":2}")],
            slurp.clone(),
        );
        assert_eq!(ran.out, "[{\"a\":1},{\"b\":2}]\n");
        assert_eq!(run(".", &[], slurp).out, "[]\n");
        let raw = serde_json::json!({ "raw_input": true });
        let ran = run(
            ".",
            &[Source::Bytes(b"x\ny"), Source::Bytes(b"z\n\n")],
            raw.clone(),
        );
        assert_eq!(lines(&ran), ["\"x\"", "\"yz\"", "\"\""]);
        let ran = run(".", &[Source::Bytes(b"a\xffb\n\xf0\x80\x80\x80")], raw);
        assert_eq!(lines(&ran), ["\"a\u{fffd}b\"", "\"\u{fffd}\""]);
        let both = serde_json::json!({ "raw_input": true, "slurp": true });
        assert_eq!(
            run(".", &[Source::Bytes(b"x\n"), Source::Bytes(b"y")], both).out,
            "\"x\\ny\"\n"
        );
        let stream = serde_json::json!({ "stream": true });
        let ran = run(PLACED, &[Source::Bytes(b"[1,\n[2]]\n")], stream);
        assert_eq!(
            lines(&ran),
            [
                r#"[[[0],1],"f0.json",1]"#,
                r#"[[[1,0],2],"f0.json",2]"#,
                r#"[[[1,0]],"f0.json",2]"#,
                r#"[[[1]],"f0.json",2]"#,
            ]
        );
    }

    const MISSING: &str = "jq: error: Could not open file f1.json: No such file or directory\n";

    #[test]
    fn a_failed_input_is_reported_and_read_past() {
        // jq's reader names the input fopen refused and goes on to the
        // next, and a value runs on across it; the exit status is 2.
        for size in [1, 1 << 20] {
            let ran = run_with(
                config(PLACED, 3, none()),
                &[
                    Source::Bytes(b"[1,"),
                    Source::Missing,
                    Source::Bytes(b"2]\n"),
                ],
                size,
            );
            assert_eq!(
                (ran.out.as_str(), ran.err.as_str(), ran.status),
                ("[[1,2],\"f2.json\",1]\n", MISSING, 2)
            );
        }
        // A directory opens and fails at its first read, in bare words.
        let directory = Source::Fails(
            b"",
            r#"{"kind":"error","message":"Is a directory","read":true}"#,
        );
        let ran = run(".", &[directory, Source::Bytes(b"1\n")], none());
        assert_eq!(
            (ran.out.as_str(), ran.err.as_str()),
            ("1\n", "jq: error: Is a directory\n")
        );
        // A read that fails midway loses the line it was reading.
        let failing = Source::Fails(
            b"1\n[\n  2\n]",
            r#"{"kind":"error","message":"Permission denied","read":true}"#,
        );
        let ran = run(".", &[failing, Source::Bytes(b",3]\n")], none());
        assert_eq!(
            (ran.out.as_str(), ran.err.as_str()),
            ("1\n[2,3]\n", "jq: error: Permission denied\n")
        );
        // Under -R the lines run on across a failed input.
        let raw = serde_json::json!({ "raw_input": true });
        let ran = run(
            ".",
            &[Source::Bytes(b"x"), Source::Missing, Source::Bytes(b"y\n")],
            raw,
        );
        assert_eq!((ran.out.as_str(), ran.err.as_str()), ("\"xy\"\n", MISSING));
    }

    #[test]
    fn the_loop_stops_after_the_run_a_failed_read_went_on_to() {
        let ran = run(
            ".",
            &[
                Source::Bytes(b"1 2"),
                Source::Missing,
                Source::Bytes(b"3 4"),
            ],
            none(),
        );
        assert_eq!((ran.out.as_str(), ran.status), ("1\n23\n", 2));
    }

    #[test]
    fn null_input_reads_only_what_the_program_asks_for() {
        let null = serde_json::json!({ "null_input": true });
        let ran = run("1", &[Source::Missing], null.clone());
        assert_eq!(
            (ran.out.as_str(), ran.err.as_str(), ran.status, ran.reads),
            ("1\n", "", 0, 0)
        );
        let ran = run(
            "[input, input_filename]",
            &[Source::Bytes(b"1 2")],
            null.clone(),
        );
        assert_eq!(ran.out, "[1,\"f0.json\"]\n");
        let ran = run("input", &[Source::Missing], null);
        assert_eq!(
            (ran.err.as_str(), ran.status),
            (
                "jq: error: Could not open file f0.json: No such file or directory\njq: error (at f0.json:0): break\n",
                2
            )
        );
    }

    #[test]
    fn errors_halts_and_messages_go_to_stderr_in_order() {
        let ran = run(
            r#"debug, ("a\u0000b" | stderr), error("x\u0000y")"#,
            &[Source::Bytes(b"{\"a\":1}")],
            none(),
        );
        assert_eq!(ran.out, "{\"a\":1}\n\"a\\u0000b\"\n");
        assert_eq!(
            ran.err,
            "[\"DEBUG:\",{\"a\":1}]\na\0bjq: error (at f0.json:0): x\n"
        );
        assert_eq!(ran.status, 5);
        let sorted = serde_json::json!({ "sort_keys": true, "ascii_output": true });
        let ran = run(
            "debug | empty",
            &[Source::Bytes(b"{\"b\":\"\xc3\xa9\",\"a\":1}")],
            sorted,
        );
        assert_eq!(ran.err, "[\"DEBUG:\",{\"a\":1,\"b\":\"\\u00e9\"}]\n");
        let ran = run("error({a:1})", &[Source::Bytes(b"1")], none());
        assert_eq!(
            ran.err,
            "jq: error (at f0.json:0) (not a string): {\"a\":1}\n"
        );
        let ran = run(
            r#"if . == 2 then "bye\n" | halt_error(3) else . end"#,
            &[Source::Bytes(b"1 2 3")],
            none(),
        );
        assert_eq!(
            (ran.out.as_str(), ran.err.as_str(), ran.status),
            ("1\n", "bye\n", 3)
        );
        let ran = run("{a:1} | halt_error", &[Source::Bytes(b"1")], none());
        assert_eq!((ran.err.as_str(), ran.status), ("{\"a\":1}\n", 5));
        let ran = run("halt", &[Source::Bytes(b"1 2")], none());
        assert_eq!((ran.out.as_str(), ran.status), ("", 0));
    }

    #[test]
    fn exit_status_follows_jqs_main_loop() {
        let e = serde_json::json!({ "exit_status": true });
        for (program, input, status) in [
            (".", &b"1"[..], 0),
            (".", b"false", 1),
            (".", b"null", 1),
            ("empty", b"1", 4),
            ("if . == 1 then false else empty end", b"1 2", 1),
            ("error", b"\"x\"", 5),
        ] {
            assert_eq!(
                run(program, &[Source::Bytes(input)], e.clone()).status,
                status,
                "{program}"
            );
        }
        // jq prints nan as null but counts it as a number, however it prints.
        for ascii_output in [false, true] {
            let options = serde_json::json!({ "exit_status": true, "ascii_output": ascii_output });
            let ran = run(".", &[Source::Bytes(b"nan")], options);
            assert_eq!((ran.out.as_str(), ran.status), ("null\n", 0));
        }
        assert_eq!(run("empty", &[Source::Bytes(b"1")], none()).status, 0);
        assert_eq!(run("error", &[Source::Bytes(b"\"x\" 1")], none()).status, 5);
    }

    #[test]
    fn the_exit_status_reads_the_runs_as_jq_does() {
        // Each case: a program, the documents it runs on, -e, the status.
        let cases: &[(&str, &[u8], bool, i32)] = &[
            ("1, false", b"1", true, 1),
            ("false, 1", b"1", true, 0),
            ("null", b"1", true, 1),
            (r#"if . == 1 then "false" else 0.0 end"#, b"1 2", true, 0),
            (".", b"", true, 4),
            (".", b"", false, 0),
            ("null", b"1", false, 0),
            (r#"if . == 1 then error("x") else 1 end"#, b"1 2", false, 0),
            (r#"if . == 1 then 1 else error("x") end"#, b"1 2", false, 5),
            (
                r#"if . == 1 then error("x") else false end"#,
                b"1 2",
                true,
                1,
            ),
            ("if . == 1 then false else empty end", b"1 2", true, 1),
            ("if . == 1 then 1 else empty end", b"1 2", true, 0),
            ("halt", b"1", false, 0),
            ("null | halt_error(2)", b"1", false, 2),
            ("null | halt_error(-1)", b"1", false, 0),
            ("null | halt_error(-1)", b"1", true, 1),
            ("null | halt_error(1.5)", b"1", false, 1),
            ("null | halt_error(300)", b"1", false, 44),
        ];
        for (program, input, exit_status, status) in cases {
            let options = serde_json::json!({ "exit_status": exit_status });
            let ran = run(program, &[Source::Bytes(input)], options);
            assert_eq!(ran.status, *status, "{program} on {input:?}");
        }
    }

    #[test]
    fn a_piece_reads_on_to_finish_its_last_character() {
        for (piece, missing) in [
            (&b"a"[..], 0),
            (b"ab", 0),
            (b"a\xe2", 2),
            (b"a\xe2\x82", 1),
            (b"a\xe2\x82\xac", 0),
            (b"a\xf0\x9f", 2),
            (b"a\x80", 0),
            (b"a\xff", 0),
        ] {
            assert_eq!(utf8_missing(piece), missing, "{piece:?}");
        }
    }

    #[test]
    fn args_bind_in_the_order_given() {
        let options = serde_json::json!({
            "null_input": true,
            "named": [["b", "1"], ["a", "\"x\""]],
            "positional": ["2", "[3]"],
        });
        let ran = run("$ARGS, $a", &[], options);
        assert_eq!(
            ran.out,
            "{\"positional\":[2,[3]],\"named\":{\"b\":1,\"a\":\"x\"}}\n\"x\"\n"
        );
    }

    #[test]
    fn a_binding_is_held_once_for_its_name_and_args() {
        // A 1 MB --rawfile fits in a room that holds it once, read through
        // its name or through $ARGS.named.
        let blob = format!("\"{}\"", "x".repeat(1_000_000));
        for program in ["$blob | length", "$ARGS.named.blob | length"] {
            let options = serde_json::json!({
                "null_input": true,
                "named": [["blob", blob]],
                "memory": 2_400_000,
            });
            let ran = run(program, &[], options);
            assert_eq!(
                (ran.out.as_str(), ran.status),
                ("1000000\n", 0),
                "{program}"
            );
        }
    }

    #[test]
    fn a_debug_line_reaches_stderr_before_the_output_after_it() {
        // A reader that stops at the first output still finds the line
        // `debug` wrote before it.
        let config = config(
            "(1 | debug), until(false; .)",
            0,
            serde_json::json!({ "null_input": true }),
        );
        let mut stream = open(config.to_string().as_bytes()).unwrap();
        let mut out = Vec::new();
        while out.is_empty() {
            stream.drain(&mut out).unwrap();
        }
        let mut err = Vec::new();
        stream.take_stderr(&mut err);
        assert_eq!(
            (out.as_slice(), err.as_slice()),
            (&b"1\n"[..], &b"[\"DEBUG:\",1]\n"[..])
        );
        assert!(stream.cancel());
        while stream.busy() {
            stream.drain(&mut Vec::new()).unwrap();
        }
    }

    #[test]
    fn memory_past_the_room_ends_the_stream() {
        // A slurp counts each value it keeps and the commas it joins with.
        let options = serde_json::json!({ "slurp": true, "memory": 4096 });
        let text: &'static [u8] = Box::leak(b"1\n".repeat(3000).into_boxed_slice());
        let mut stream = open(config(".", 1, options).to_string().as_bytes()).unwrap();
        let mut out = Vec::new();
        let mut failed = None;
        let mut fed = false;
        'run: loop {
            while stream.busy() {
                if let Err(error) = stream.drain(&mut out) {
                    failed = Some(error.message);
                    break 'run;
                }
            }
            if stream.request(&mut Vec::new()).is_none() {
                break;
            }
            let reply: &[u8] = if fed {
                br#"{"kind":"end"}"#
            } else {
                br#"{"kind":"data"}"#
            };
            let data: &[u8] = if fed { b"" } else { text };
            fed = true;
            if let Err(error) = stream.respond(reply, data, &mut out) {
                failed = Some(error.message);
                break;
            }
        }
        assert_eq!(failed.as_deref(), Some(EXHAUSTED));
    }

    #[test]
    fn whitespace_between_documents_is_not_held() {
        // A room smaller than the whitespace between two documents still
        // reads both: only what a document holds counts.
        let mut text = b"1\n".to_vec();
        text.extend_from_slice(&b"    \n".repeat(2000));
        text.extend_from_slice(b"2\n");
        let text: &'static [u8] = Box::leak(text.into_boxed_slice());
        let room = serde_json::json!({ "memory": 4096 });
        let ran = run_with(config(".", 1, room), &[Source::Bytes(text)], 1 << 20);
        assert_eq!(ran.out, "1\n2\n");
        let mut text = b"\x1e]\n".to_vec();
        text.extend_from_slice(&b"    \n".repeat(2000));
        text.extend_from_slice(b"\x1e2\n");
        let text: &'static [u8] = Box::leak(text.into_boxed_slice());
        let room = serde_json::json!({ "memory": 4096, "seq": true });
        let ran = run_with(config(".", 1, room), &[Source::Bytes(text)], 1 << 20);
        assert_eq!(
            (ran.out.as_str(), ran.err.as_str()),
            (
                "\x1e2\n",
                "jq: ignoring parse error: Unmatched ']' at line 1, column 2 (need RS to resync)\n"
            )
        );
    }

    #[test]
    fn a_document_the_room_refuses_is_freed_after_cancel() {
        // The document read whole as the memory ran out is left for the
        // host's cancel to free a slice at a time.
        let text: &'static [u8] = Box::leak(
            format!("[{}[]]", "[],".repeat(1300))
                .into_bytes()
                .into_boxed_slice(),
        );
        let options = serde_json::json!({ "memory": 30_000 });
        let mut stream = open(config("length", 1, options).to_string().as_bytes()).unwrap();
        let mut replies: &[(&[u8], &[u8])] =
            &[(br#"{"kind":"data"}"#, text), (br#"{"kind":"end"}"#, b"")];
        let failed = 'run: loop {
            while stream.busy() {
                if let Err(error) = stream.drain(&mut Vec::new()) {
                    break 'run error.message;
                }
            }
            stream.request(&mut Vec::new()).expect("a read");
            let ((reply, data), rest) = replies.split_first().expect("a reply left");
            replies = rest;
            stream.respond(reply, data, &mut Vec::new()).unwrap();
        };
        assert_eq!(failed, EXHAUSTED);
        assert!(stream.cancel());
        assert!(stream.busy());
        while stream.busy() {
            stream.drain(&mut Vec::new()).unwrap();
        }
    }

    #[test]
    fn a_document_is_charged_to_the_run_as_it_is_read() {
        // Each empty array is a list of its own: the text is a fraction of
        // the memory the value holds.
        let text: &'static [u8] = Box::leak(
            format!("[{}[]]", "[],".repeat(2000))
                .into_bytes()
                .into_boxed_slice(),
        );
        for (memory, refused) in [(1 << 20, false), (50_000, true)] {
            let options = serde_json::json!({ "memory": memory });
            let mut stream = open(config("length", 1, options).to_string().as_bytes()).unwrap();
            let mut out = Vec::new();
            let mut failed = None;
            let mut fed = false;
            'run: loop {
                while stream.busy() {
                    if let Err(error) = stream.drain(&mut out) {
                        failed = Some(error.message);
                        break 'run;
                    }
                }
                if stream.request(&mut Vec::new()).is_none() {
                    break;
                }
                let (reply, data): (&[u8], &[u8]) = if fed {
                    (br#"{"kind":"end"}"#, b"")
                } else {
                    (br#"{"kind":"data"}"#, text)
                };
                fed = true;
                stream.respond(reply, data, &mut out).unwrap();
            }
            if refused {
                assert_eq!(failed.as_deref(), Some(EXHAUSTED));
            } else {
                assert_eq!(
                    (failed, String::from_utf8(out).unwrap()),
                    (None, "2001\n".into())
                );
            }
        }
    }

    #[test]
    fn a_run_waiting_on_input_cancels_and_retires() {
        let mut stream = open(config("[., input]", 1, none()).to_string().as_bytes()).unwrap();
        let mut out = Vec::new();
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
        assert!(stream.request(&mut Vec::new()).is_some());
        stream
            .respond(br#"{"kind":"data"}"#, b"1 ", &mut out)
            .unwrap();
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
        assert!(stream.request(&mut Vec::new()).is_some());
        assert!(stream.cancel());
        while stream.busy() {
            stream.drain(&mut out).unwrap();
        }
        assert!(stream.request(&mut Vec::new()).is_none());
        assert!(out.is_empty());
    }

    /// A few documents, whole and then damaged in one place at a time, each
    /// with a number to choose by.
    fn damaged_documents() -> impl Iterator<Item = (String, u64)> {
        const TEXT: &str = "{\"a\": 1.50, \"b\": [true, null, -0.25], \"a\": \"x\\ny\"}\n[\"\u{e9}\", 1e3, {}]\n12 \"z\" nan\n";
        const DAMAGE: [&str; 16] = [
            "\"", "{", "}", "[", "]", ",", ":", "\n", " ", "\\", "0", "-", "t", "\u{1e}", "\u{0}",
            "'",
        ];
        let mut state = 0x9E37_79B9_7F4A_7C15_u64;
        (0..1500).map(move |round| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            let mut text: Vec<char> = TEXT.chars().collect();
            if round > 0 {
                let at = (state >> 8) as usize % text.len();
                let end = at + (state >> 32) as usize % 3;
                let new = DAMAGE[(state >> 40) as usize % DAMAGE.len()];
                text.splice(at..end.min(text.len()), new.chars());
            }
            (text.into_iter().collect(), state)
        })
    }

    /// Tokens an input holds whole are read in one go; in one-byte pieces
    /// none is, so damaged documents read both ways check the short cut.
    #[test]
    fn whole_tokens_read_as_their_bytes_do() {
        for (text, chosen) in damaged_documents() {
            let text: &'static str = String::leak(text);
            let seq = serde_json::json!({ "seq": chosen & 1 == 0 });
            let read = |size| {
                let ran = run_with(
                    config(".", 1, seq.clone()),
                    &[Source::Bytes(text.as_bytes())],
                    size,
                );
                (ran.out, ran.err, ran.status)
            };
            let bytes = read(1);
            assert_eq!(read(1 << 20), bytes, "{text:?}");
            assert_eq!(read(11), bytes, "{text:?}");
        }
    }

    /// The most steps in a row that did no work and gave no document, error
    /// or call for more, which only the budget of a `drain` would end.
    fn longest_idle(mut parser: Parser, text: &[u8], size: usize, seq: bool) -> usize {
        let (mut idle, mut longest) = (0, 0);
        let pieces = text.len().div_ceil(size);
        for (at, piece) in text.chunks(size).enumerate() {
            parser.feed(piece.to_vec(), at + 1 < pieces);
            loop {
                match parser.next().unwrap() {
                    Parsed::Worked(0) => idle += 1,
                    Parsed::Worked(_) | Parsed::Value(_) => idle = 0,
                    Parsed::Error(_) if seq => idle = 0,
                    // jq reads no further.
                    Parsed::Error(_) => return longest,
                    Parsed::Empty => {
                        idle = 0;
                        break;
                    }
                }
                longest = longest.max(idle);
                assert!(longest < 100, "{text:?} in pieces of {size}");
            }
        }
        longest
    }

    /// A `drain` counts what the scanner did, so a step that does nothing
    /// must not be followed by another: the loop would never hand back.
    #[test]
    fn the_reader_always_moves_on() {
        let mut longest = 0;
        for (text, _) in damaged_documents() {
            for (seq, streaming, stream_errors) in [
                (false, false, false),
                (true, false, false),
                (false, true, false),
                (true, true, false),
                (false, true, true),
                (true, true, true),
            ] {
                for size in [1, 11, 1 << 20] {
                    let parser = Parser::new(seq, streaming, stream_errors);
                    longest = longest.max(longest_idle(parser, text.as_bytes(), size, seq));
                }
            }
        }
        assert!(longest <= 1, "{longest} steps in a row did nothing");
    }

    /// The stdout of each host call over one input, with whether it wrote to
    /// stderr.
    fn calls(program: &str, input: &[u8]) -> Vec<(String, bool)> {
        let config = config(program, 1, none());
        let mut stream = open(config.to_string().as_bytes()).unwrap();
        let mut chunks = input.chunks(16 * 1024);
        let mut calls = Vec::new();
        loop {
            while stream.busy() {
                let (mut out, mut err) = (Vec::new(), Vec::new());
                crate::drain_steps(&mut *stream, &mut out).unwrap();
                stream.take_stderr(&mut err);
                calls.push((String::from_utf8(out).unwrap(), !err.is_empty()));
            }
            if stream.request(&mut Vec::new()).is_none() {
                return calls;
            }
            match chunks.next() {
                Some(chunk) => stream.respond(br#"{"kind":"data"}"#, chunk, &mut Vec::new()),
                None => stream.respond(br#"{"kind":"end"}"#, b"", &mut Vec::new()),
            }
            .unwrap();
        }
    }

    #[test]
    fn small_documents_share_a_host_call_and_heavy_ones_do_not() {
        let small = "{\"a\": 1, \"b\": [2, 3], \"c\": \"some more text\"}\n".repeat(4000);
        let reads = small.len().div_ceil(16 * 1024);
        let made = calls(".a", small.as_bytes()).len();
        assert!(made <= 2 * reads + 2, "{made} calls for {reads} reads");
        // Each of these runs is more than a slice on its own.
        let heavy = "1\n".repeat(12);
        for (out, _) in calls("[range(100000)] | length", heavy.as_bytes()) {
            assert!(out.lines().count() <= crate::STEPS, "{out}");
        }
    }

    #[test]
    fn freeing_a_large_value_takes_many_host_calls() {
        let made = calls("[range(400000)] as $large | 1", b"1\n");
        let printed = made.iter().position(|(out, _)| !out.is_empty()).unwrap();
        let freeing = made.len() - printed;
        assert!(freeing >= 5, "{freeing} calls free 400,000 numbers");
    }

    #[test]
    fn what_follows_an_error_waits_for_it_to_be_handed_over() {
        let input = "1\n".repeat(100) + "null\n" + &"2\n".repeat(100);
        let calls = calls("if . == null then error else . end", input.as_bytes());
        let spoke = calls.iter().position(|(_, err)| *err).unwrap();
        let before: String = calls[..=spoke]
            .iter()
            .map(|(out, _)| out.as_str())
            .collect();
        assert_eq!(before, "1\n".repeat(100));
    }

    #[test]
    fn failing_documents_share_a_host_call() {
        let made = calls("error", "1\n".repeat(200).as_bytes()).len();
        assert!(made <= 200 / SPOKEN + 4, "{made} calls");
    }

    #[test]
    fn a_small_step_budget_gives_the_same_answers() {
        let options = serde_json::json!({ "steps": 1 });
        let ran = run(
            "[., input]",
            &[Source::Bytes(b"{\"a\":[1,2]} 3 4")],
            options,
        );
        assert_eq!(ran.out, "[{\"a\":[1,2]},3]\n");
        assert_eq!(ran.err, "jq: error (at f0.json:0): break\n");
    }
}
