//! awk as mawk 1.3.4 runs it, as mirage models it: the program compiles
//! to bytecode, and a machine with explicit stacks runs a bounded number
//! of steps per call, so the host can yield between any two. Every file
//! and command the program reaches is a request the host serves.

mod buffer;
mod compile;
mod format;
mod io;
mod lexer;
mod parser;
mod text;
mod value;
mod vm;

#[cfg(test)]
mod tests;

use serde::Deserialize;

use crate::{Stream, StreamError, constants::DRAIN_STEPS, parse_config};

use self::compile::compile;
use self::parser::parse;
use self::text::{compile_ere, unescape};
use self::vm::{Machine, Setup};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    #[serde(deserialize_with = "crate::latin1")]
    program: Vec<u8>,
    /// The operands as typed, ARGV[1] onward.
    #[serde(default, deserialize_with = "crate::latin1_list")]
    operands: Vec<Vec<u8>>,
    /// The `-v` assignments, each `name=value` as typed.
    #[serde(default, deserialize_with = "crate::latin1_list")]
    assignments: Vec<Vec<u8>>,
    /// Each `-F`'s separator as typed, in turn: the last is FS.
    #[serde(default, deserialize_with = "crate::latin1_list")]
    fs: Vec<Vec<u8>>,
    /// The exported environment, each `name=value`.
    #[serde(default, deserialize_with = "crate::latin1_list")]
    environ: Vec<Vec<u8>>,
    /// The workspace's memory room in bytes; none for no cap.
    #[serde(default)]
    memory: Option<u64>,
}

enum Awk {
    Running(Box<Machine>),
    Retiring {
        machine: Option<Box<Machine>>,
        status: i32,
    },
    /// A program awk refused to run: the message, then nothing.
    Refused(Vec<u8>),
}

fn pair(item: &[u8]) -> Option<(Vec<u8>, Vec<u8>)> {
    let eq = item.iter().position(|&c| c == b'=')?;
    Some((item[..eq].to_vec(), item[eq + 1..].to_vec()))
}

pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let config: Config = parse_config(config)?;
    let program = match parse(&config.program) {
        Ok(program) => program,
        Err(mut message) => {
            message.push(b'\n');
            return Ok(Box::new(Awk::Refused(message)));
        }
    };
    let setup = Setup {
        memory: config.memory,
        operands: config.operands,
        assignments: config
            .assignments
            .iter()
            .filter_map(|item| pair(item))
            .map(|(name, value)| (name, unescape(&value)))
            .collect(),
        fs: config.fs.last().map(|fs| unescape(fs)),
        environ: config
            .environ
            .iter()
            .filter_map(|item| pair(item))
            .collect(),
    };
    // mawk compiles each separator `-F` or `-v` sets before the program
    // runs, and refuses every bad one as at its line 0; one byte is
    // literal. The host keeps each option's order but not the order
    // between the two, so the `-F`s go first, as they are most often
    // typed.
    let typed: Vec<Vec<u8>> = config.fs.iter().map(|fs| unescape(fs)).collect();
    let assigned = setup
        .assignments
        .iter()
        .filter(|(name, _)| matches!(name.as_slice(), b"FS" | b"RS"))
        .map(|(_, value)| value);
    let refused: Vec<u8> = typed
        .iter()
        .chain(assigned)
        .filter(|separator| separator.len() > 1)
        .filter_map(|separator| compile_ere(separator).err())
        .flat_map(|why| [b"awk: line 0: ".as_slice(), &why, b"\n"].concat())
        .collect();
    if !refused.is_empty() {
        return Ok(Box::new(Awk::Refused(refused)));
    }
    Ok(Box::new(Awk::Running(Box::new(Machine::new(
        compile(&program),
        setup,
    )))))
}

impl Stream for Awk {
    fn feed(&mut self, _input: &[u8], _out: &mut Vec<u8>) -> Result<(), StreamError> {
        Err(StreamError::new("awk reads its input through requests"))
    }

    /// The run's end: what standard output still holds goes after the
    /// diagnostic that ended it, as mawk flushes it on its way out.
    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        if let Awk::Running(machine) = self {
            machine.io.flush_block();
            out.append(&mut machine.io.out);
        }
        Ok(())
    }

    fn busy(&self) -> bool {
        match self {
            Awk::Running(machine) => {
                machine.io.reporting()
                    || (machine.io.idle() && (!machine.done || machine.io.fatal.is_some()))
            }
            Awk::Retiring { machine, .. } => machine.is_some(),
            Awk::Refused(_) => false,
        }
    }

    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        match self {
            Awk::Running(machine) => {
                machine.run(DRAIN_STEPS);
                if !machine.reporting() {
                    out.append(&mut machine.io.out);
                }
            }
            Awk::Retiring { machine, .. } => {
                if machine
                    .as_mut()
                    .is_some_and(|machine| machine.retire(DRAIN_STEPS))
                {
                    *machine = None;
                }
            }
            Awk::Refused(_) => {}
        }
        Ok(())
    }

    fn cancel(&mut self) -> bool {
        let status = self.status();
        let previous = std::mem::replace(
            self,
            Awk::Retiring {
                machine: None,
                status,
            },
        );
        let machine = match previous {
            Awk::Running(machine) => Some(machine),
            Awk::Retiring { machine, .. } => machine,
            Awk::Refused(_) => None,
        };
        *self = Awk::Retiring { machine, status };
        true
    }

    fn request(&mut self, data: &mut Vec<u8>) -> Option<Vec<u8>> {
        match self {
            Awk::Running(machine) => machine.io.take_request(data),
            Awk::Retiring { .. } | Awk::Refused(_) => None,
        }
    }

    fn respond(
        &mut self,
        reply: &[u8],
        data: &[u8],
        _out: &mut Vec<u8>,
    ) -> Result<(), StreamError> {
        match self {
            Awk::Running(machine) => machine.io.answer(reply, data).map_err(StreamError::new),
            Awk::Retiring { .. } | Awk::Refused(_) => {
                Err(StreamError::new("no request is waiting"))
            }
        }
    }

    fn status(&self) -> i32 {
        match self {
            Awk::Running(machine) => machine.status,
            Awk::Retiring { status, .. } => *status,
            Awk::Refused(_) => 2,
        }
    }

    fn take_stderr(&mut self, err: &mut Vec<u8>) {
        match self {
            Awk::Running(machine) => err.append(&mut machine.io.err),
            Awk::Retiring { .. } => {}
            Awk::Refused(message) => err.append(message),
        }
    }

    fn has_stderr(&self) -> bool {
        match self {
            Awk::Running(machine) => !machine.io.err.is_empty(),
            Awk::Retiring { .. } => false,
            Awk::Refused(message) => !message.is_empty(),
        }
    }
}
