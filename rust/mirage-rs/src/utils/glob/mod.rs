use serde::Deserialize;

mod compile;
mod evaluate;
mod flat;
mod reverse;
mod segments;
#[cfg(test)]
mod tests;

use crate::{Stream, StreamError, parse_config};
pub(crate) use compile::quote;
use compile::{Compiler, Dialect, Program, is};
use evaluate::Evaluator;
use flat::{Flat, Resume};
use reverse::Reverse;
pub(crate) use segments::{Ahead, Pace, Segments, Text};

const WORK: usize = 2048;

/// The tokens of a pattern without groups that count as one step of `WORK`.
const TOKENS: usize = 32;

/// The steps of reading a pattern that take about as long as passing a unit
/// of a text.
const READS: usize = 16;

pub(crate) struct CompiledGlob {
    program: Program,
    flat: Option<Flat>,
}

fn compiled(pattern: Vec<u32>) -> Program {
    let mut compiler = Compiler::new(pattern, Dialect::Shell, false, false);
    while !compiler.done() {
        compiler.step();
    }
    compiler.program
}

/// A shell pattern as what its stars part, or the matcher of one with an
/// extglob group. Reading one of little but `[:` takes a step for each pair
/// of them.
pub(crate) async fn read<P, E>(
    pattern: &[u32],
    extglob: bool,
    nocase: bool,
    utf8: bool,
    pace: &mut Pace<'_, P>,
) -> Result<Result<Segments, Box<dyn Stream>>, E>
where
    P: AsyncFnMut() -> Result<(), E>,
{
    let mut compiler = Compiler::new(pattern.to_vec(), Dialect::Shell, extglob, nocase);
    while !compiler.done() {
        for _ in 0..READS {
            compiler.step();
        }
        pace.spend(1).await?;
    }
    Ok(Segments::new(&compiler.program, utf8)
        .ok_or_else(|| Box::new(Glob::new(compiler, Operation::Matches, false)) as Box<dyn Stream>))
}

impl CompiledGlob {
    pub(crate) fn new(pattern: Vec<u32>) -> Self {
        let program = compiled(pattern);
        let flat = Flat::new(&program);
        Self { program, flat }
    }

    pub(crate) fn matches(&self, subject: &[u32]) -> bool {
        match &self.flat {
            Some(flat) => flat.matches(subject, false),
            None => Evaluator::matches(&self.program, subject, false),
        }
    }

    /// Where in the pattern a match could stand once it has read `subject`.
    /// Two subjects it stands alike after match alike with any one text
    /// behind them. None for a pattern with an extglob group.
    pub(crate) fn reached(&self, subject: &[u32]) -> Option<Vec<bool>> {
        self.flat.as_ref().map(|flat| flat.reached(subject))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TailsConfig {
    patterns: Vec<Vec<u32>>,
}

/// Several patterns, asked once per name whether any matches the name or
/// the part after any slash in it.
struct Tails {
    patterns: Vec<CompiledGlob>,
    subject: Vec<u32>,
}

pub(crate) fn open_tails(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let config: TailsConfig = parse_config(config)?;
    if config.patterns.iter().flatten().any(|&cp| cp > 0x10ffff) {
        return Err(StreamError::new("glob unit is past U+10FFFF"));
    }
    Ok(Box::new(Tails {
        patterns: config.patterns.into_iter().map(CompiledGlob::new).collect(),
        subject: Vec::new(),
    }))
}

impl Stream for Tails {
    fn feed(&mut self, _input: &[u8], _out: &mut Vec<u8>) -> Result<(), StreamError> {
        Err(StreamError::new("this stream answers only tests"))
    }

    fn finish(&mut self, _out: &mut Vec<u8>) -> Result<(), StreamError> {
        Ok(())
    }

    fn test(&mut self, input: &[u8]) -> Result<bool, StreamError> {
        if input.len() % 4 != 0 {
            return Err(StreamError::new("glob subject ends inside a u32 unit"));
        }
        self.subject.clear();
        self.subject.extend(
            input
                .chunks_exact(4)
                .map(|unit| u32::from_le_bytes([unit[0], unit[1], unit[2], unit[3]])),
        );
        let subject = &self.subject;
        let slash = u32::from(b'/');
        let mut starts = std::iter::once(0).chain(
            subject
                .iter()
                .enumerate()
                .filter(|(_, unit)| **unit == slash)
                .map(|(at, _)| at + 1),
        );
        Ok(starts.any(|start| {
            self.patterns
                .iter()
                .any(|pattern| pattern.matches(&subject[start..]))
        }))
    }
}

fn yes() -> bool {
    true
}

#[derive(Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum Operation {
    Matches,
    End {
        #[serde(default)]
        start: usize,
        #[serde(default = "yes")]
        longest: bool,
    },
    Suffix {
        #[serde(default = "yes")]
        longest: bool,
    },
    Replace {
        #[serde(default)]
        all: bool,
        #[serde(default)]
        anchor: Option<String>,
    },
    Shape,
    Parts,
    Literal,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    pattern: Vec<u32>,
    #[serde(default)]
    dialect: Dialect,
    #[serde(default)]
    extglob: bool,
    #[serde(default)]
    period: bool,
    #[serde(default)]
    nocase: bool,
    operation: Operation,
}

#[derive(Deserialize)]
struct Request {
    #[serde(flatten)]
    operation: Operation,
    #[serde(default)]
    reuse_subject: bool,
}

struct Glob {
    compiler: Option<Compiler>,
    program: Option<Program>,
    flat: Option<Option<Flat>>,
    /// Where a whole match by `flat` stands.
    resume: Resume,
    reverse: Option<Reverse>,
    reversed_compiler: Option<Compiler>,
    reversed: Option<Program>,
    subject: Vec<u32>,
    partial: Vec<u8>,
    operation: Operation,
    period: bool,
    forward: Evaluator,
    backward: Evaluator,
    active: bool,
    started: bool,
    query: bool,
    cursor: usize,
    emitted: bool,
    group_end: usize,
}

pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let config: Config = parse_config(config)?;
    validate_operation(&config.operation)?;
    if config.pattern.iter().any(|&cp| cp > 0x10ffff) {
        return Err(StreamError::new("glob unit is past U+10FFFF"));
    }
    let compiler = Compiler::new(
        config.pattern,
        config.dialect,
        config.extglob,
        config.nocase,
    );
    Ok(Box::new(Glob::new(
        compiler,
        config.operation,
        config.period,
    )))
}

fn validate_operation(operation: &Operation) -> Result<(), StreamError> {
    match operation {
        Operation::Replace {
            anchor: Some(anchor),
            ..
        } if anchor != "#" && anchor != "%" => {
            Err(StreamError::new("glob replacement anchor is #, %, or null"))
        }
        _ => Ok(()),
    }
}

fn emit_number(out: &mut Vec<u8>, value: usize) {
    out.extend_from_slice(value.to_string().as_bytes());
}
fn emit_option(out: &mut Vec<u8>, value: Option<usize>) {
    if let Some(value) = value {
        emit_number(out, value);
    } else {
        out.extend_from_slice(b"null");
    }
}

impl Glob {
    fn new(compiler: Compiler, operation: Operation, period: bool) -> Self {
        Self {
            compiler: Some(compiler),
            program: None,
            flat: None,
            resume: Resume::default(),
            reverse: None,
            reversed_compiler: None,
            reversed: None,
            subject: Vec::new(),
            partial: Vec::new(),
            operation,
            period,
            forward: Evaluator::default(),
            backward: Evaluator::default(),
            active: false,
            started: false,
            query: false,
            cursor: 0,
            emitted: false,
            group_end: 0,
        }
    }
    fn decode(&mut self, units: &[u8]) -> Result<(), StreamError> {
        for unit in units.chunks_exact(4) {
            let cp = u32::from_le_bytes(unit.try_into().expect("four bytes"));
            if cp > 0x10ffff {
                return Err(StreamError::new("glob unit is past U+10FFFF"));
            }
            self.subject.push(cp);
        }
        Ok(())
    }
    fn needs_reverse(&self) -> bool {
        match &self.operation {
            Operation::Suffix { .. } => true,
            Operation::Replace { anchor, .. } => anchor.as_deref() == Some("%"),
            _ => false,
        }
    }
    fn compile_step(&mut self) -> bool {
        if let Some(compiler) = &mut self.compiler {
            compiler.step();
            if compiler.done() {
                self.program = self.compiler.take().map(|compiler| compiler.program);
            }
            return true;
        }
        if self.needs_reverse() && self.reversed.is_none() {
            if let Some(compiler) = &mut self.reversed_compiler {
                compiler.step();
                if compiler.done() {
                    self.reversed = self
                        .reversed_compiler
                        .take()
                        .map(|compiler| compiler.program);
                }
            } else {
                let reverse = self.reverse.get_or_insert_with(Reverse::new);
                let program = self.program.as_ref().expect("compiled pattern");
                if reverse.step(program) {
                    let units = std::mem::take(&mut reverse.units);
                    self.reversed_compiler = Some(Compiler::new(
                        units,
                        program.dialect,
                        program.extglob,
                        program.nocase,
                    ));
                    self.reverse = None;
                }
            }
            return true;
        }
        false
    }
    fn selected(&mut self, reverse: bool) -> (&Program, &mut Evaluator) {
        if reverse {
            (
                self.reversed.as_ref().expect("reversed pattern"),
                &mut self.backward,
            )
        } else {
            (
                self.program.as_ref().expect("compiled pattern"),
                &mut self.forward,
            )
        }
    }
    fn query_step(&mut self, start: usize, longest: bool, reverse: bool) -> Option<Option<usize>> {
        let period = self.period && self.subject.first() == Some(&u32::from(b'.')) && !reverse;
        if !self.query {
            let retain_runs = !matches!(self.operation, Operation::Matches);
            let (program, evaluator) = self.selected(reverse);
            evaluator.start((0, program.units.len(), start), retain_runs);
            self.query = true;
            return None;
        }
        let subject = &self.subject;
        let (program, evaluator) = if reverse {
            (
                self.reversed.as_ref().expect("reversed pattern"),
                &mut self.backward,
            )
        } else {
            (
                self.program.as_ref().expect("compiled pattern"),
                &mut self.forward,
            )
        };
        if let Some(answer) = evaluator.answer.take() {
            self.query = false;
            return Some(if longest {
                answer.last().map(|&(_, hi)| hi - 1)
            } else {
                answer.first().map(|&(lo, _)| lo)
            });
        }
        evaluator.step(program, subject, reverse, period);
        None
    }
    fn result_step(&mut self, out: &mut Vec<u8>) {
        match self.operation.clone() {
            Operation::Shape => {
                if !self.started {
                    out.push(b'[');
                    self.started = true;
                }
                let program = self.program.as_ref().expect("compiled pattern");
                if self.cursor < program.units.len() {
                    if self.emitted {
                        out.push(b',');
                    }
                    if let Some(group) = program.groups.get(&self.cursor) {
                        emit_number(out, usize::from(b'*'));
                        self.cursor = group.end;
                    } else {
                        emit_number(out, program.units[self.cursor] as usize);
                        self.cursor += 1;
                    }
                    self.emitted = true;
                } else {
                    out.push(b']');
                    self.active = false;
                }
            }
            Operation::Parts => {
                if !self.started {
                    out.extend_from_slice(b"[[");
                    self.started = true;
                }
                let program = self.program.as_ref().expect("compiled pattern");
                if self.cursor < program.units.len() {
                    if let Some(group) = program.groups.get(&self.cursor) {
                        self.group_end = self.group_end.max(group.end);
                    }
                    let cp = program.units[self.cursor];
                    if is(cp, b'/') && self.cursor >= self.group_end {
                        out.extend_from_slice(b"],[");
                        self.emitted = false;
                    } else {
                        if self.emitted {
                            out.push(b',');
                        }
                        emit_number(out, cp as usize);
                        self.emitted = true;
                    }
                    self.cursor += 1;
                } else {
                    out.extend_from_slice(b"]]");
                    self.active = false;
                }
            }
            Operation::Literal => {
                let program = self.program.as_ref().expect("compiled pattern");
                let flat = self.flat.get_or_insert_with(|| Flat::new(program));
                serde_json::to_writer(out, &flat.as_ref().and_then(Flat::literal))
                    .expect("glob literal serializes");
                self.active = false;
            }
            Operation::Matches => {
                let program = self.program.as_ref().expect("compiled pattern");
                let answer = match self.flat.get_or_insert_with(|| Flat::new(program)) {
                    Some(flat) => {
                        let period = self.period && self.subject.first() == Some(&u32::from(b'.'));
                        flat.advance(&self.subject, period, &mut self.resume, TOKENS)
                    }
                    None => self
                        .query_step(0, true, false)
                        .map(|end| end == Some(self.subject.len())),
                };
                if let Some(answer) = answer {
                    out.extend_from_slice(if answer { b"true" } else { b"false" });
                    self.active = false;
                }
            }
            Operation::End { start, longest } => {
                if let Some(end) = self.query_step(start, longest, false) {
                    emit_option(out, end);
                    self.active = false;
                }
            }
            Operation::Suffix { longest } => {
                if let Some(end) = self.query_step(0, longest, true) {
                    emit_option(out, end.map(|end| self.subject.len() - end));
                    self.active = false;
                }
            }
            Operation::Replace { all, anchor } => {
                if !self.started {
                    out.push(b'[');
                    self.started = true;
                }
                if self
                    .program
                    .as_ref()
                    .expect("compiled pattern")
                    .units
                    .is_empty()
                {
                    out.push(b']');
                    self.active = false;
                    return;
                }
                let reverse = anchor.as_deref() == Some("%");
                if let Some(end) = self.query_step(self.cursor, true, reverse) {
                    let found = if reverse {
                        end.map(|end| (self.subject.len() - end, self.subject.len()))
                    } else {
                        end.map(|end| (self.cursor, end))
                    };
                    let anchored = anchor.is_some();
                    if let Some((start, end)) = found
                        .filter(|&(start, end)| anchored || end > start || self.subject.is_empty())
                    {
                        if self.emitted {
                            out.push(b',');
                        }
                        out.push(b'[');
                        emit_number(out, start);
                        out.push(b',');
                        emit_number(out, end);
                        out.push(b']');
                        self.emitted = true;
                        self.cursor = end;
                        if !all || anchored || self.subject.is_empty() {
                            out.push(b']');
                            self.active = false;
                            return;
                        }
                    } else {
                        self.cursor += 1;
                    }
                    if anchored || self.cursor >= self.subject.len() {
                        out.push(b']');
                        self.active = false;
                    }
                }
            }
        }
    }
}

impl Stream for Glob {
    fn feed(&mut self, mut input: &[u8], _: &mut Vec<u8>) -> Result<(), StreamError> {
        if self.active {
            return Err(StreamError::new("glob operation is still busy"));
        }
        if !self.partial.is_empty() {
            let (head, rest) = input.split_at(input.len().min(4 - self.partial.len()));
            self.partial.extend_from_slice(head);
            input = rest;
            if self.partial.len() < 4 {
                return Ok(());
            }
            let unit = std::mem::take(&mut self.partial);
            self.decode(&unit)?;
        }
        let whole = input.len() / 4 * 4;
        self.partial.extend_from_slice(&input[whole..]);
        self.decode(&input[..whole])
    }
    fn finish(&mut self, _: &mut Vec<u8>) -> Result<(), StreamError> {
        if !self.partial.is_empty() {
            return Err(StreamError::new("glob subject ends inside a u32 unit"));
        }
        self.active = true;
        Ok(())
    }
    fn busy(&self) -> bool {
        self.active
    }
    fn test(&mut self, input: &[u8]) -> Result<bool, StreamError> {
        self.feed(input, &mut Vec::new())?;
        if !self.partial.is_empty() {
            return Err(StreamError::new("glob subject ends inside a u32 unit"));
        }
        while self.compiler.is_some() {
            self.compile_step();
        }
        let subject = std::mem::take(&mut self.subject);
        let period = self.period && subject.first() == Some(&u32::from(b'.'));
        let program = self.program.as_ref().expect("compiled pattern");
        let answer = match self.flat.get_or_insert_with(|| Flat::new(program)) {
            Some(flat) => flat.matches(&subject, period),
            None => Evaluator::matches(program, &subject, period),
        };
        self.forward = Evaluator::default();
        self.backward = Evaluator::default();
        Ok(answer)
    }
    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        for _ in 0..WORK {
            if !self.active {
                break;
            }
            if !self.compile_step() {
                self.result_step(out);
            }
        }
        Ok(())
    }
    fn begin(&mut self, config: &[u8]) -> Result<(), StreamError> {
        if self.active {
            return Err(StreamError::new("glob operation is still busy"));
        }
        let request: Request = parse_config(config)?;
        validate_operation(&request.operation)?;
        if !request.reuse_subject {
            self.subject.clear();
            self.forward = Evaluator::default();
            self.backward = Evaluator::default();
        }
        self.partial.clear();
        self.operation = request.operation;
        self.started = false;
        self.query = false;
        self.resume = Resume::default();
        self.cursor = 0;
        self.emitted = false;
        self.group_end = 0;
        Ok(())
    }
}
