//! sed as GNU sed 4.9 runs it, as mirage models it: the script compiles
//! with GNU's diagnostics, and a machine runs it a bounded number of
//! steps per call, every input and every file it reads or writes a
//! request the host serves.

mod debug;
mod exec;
mod io;
mod program;
mod script;
mod text;

#[cfg(test)]
mod tests;

use serde::Deserialize;

use crate::commands::builtin::utils::number;
use crate::request::Opening;
use crate::{Held, Stream, StreamError, constants::DRAIN_STEPS, parse_config};

use self::exec::{Machine, Options};
use self::io::Input;
use self::program::Piece;
use self::script::{Syntax, compile};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PieceConfig {
    #[serde(deserialize_with = "crate::latin1")]
    text: Vec<u8>,
    /// A -f file's name, for its diagnostics; none for an -e expression.
    #[serde(default, deserialize_with = "crate::latin1_opt")]
    file: Option<Vec<u8>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    /// The -e expressions and -f files, in the order given.
    pieces: Vec<PieceConfig>,
    #[serde(default)]
    extended: bool,
    #[serde(default)]
    utf8: bool,
    /// -n.
    #[serde(default)]
    quiet: bool,
    /// -s.
    #[serde(default)]
    separate: bool,
    /// -i.
    #[serde(default)]
    in_place: bool,
    /// --posix.
    #[serde(default)]
    posix: bool,
    /// --sandbox.
    #[serde(default)]
    sandbox: bool,
    /// -z.
    #[serde(default)]
    null_data: bool,
    /// --follow-symlinks.
    #[serde(default)]
    follow_symlinks: bool,
    /// --debug.
    #[serde(default)]
    debug: bool,
    /// -u: each line goes out as it is written, not a block at a time.
    #[serde(default)]
    unbuffered: bool,
    /// -i's SUFFIX, none when it keeps no backup.
    #[serde(default, deserialize_with = "crate::latin1_opt")]
    suffix: Option<Vec<u8>>,
    /// -l as typed, which GNU reads with `atoi`; none is 70.
    #[serde(default, deserialize_with = "crate::latin1_opt")]
    line_length: Option<Vec<u8>>,
    /// The inputs as `F` names them, each the operand at its place; none
    /// reads standard input.
    #[serde(default, deserialize_with = "crate::latin1_list")]
    inputs: Vec<Vec<u8>>,
    /// Under -i, each input's path.
    #[serde(default, deserialize_with = "crate::latin1_list")]
    paths: Vec<Vec<u8>>,
    /// What the names a script writes to resolve against.
    #[serde(default, deserialize_with = "crate::latin1")]
    cwd: Vec<u8>,
}

/// -l as GNU's `atoi` reads it: a long's low 32 bits as an int, so
/// `4294967297` is 1, and a negative length never folds, as 0 does not.
fn line_length(raw: Option<&[u8]>) -> i64 {
    raw.map_or(70, |raw| i64::from(number::atoi(raw) as i32).max(0))
}

struct Sed {
    machine: Machine,
    /// Whether the script names a `w` file, refused or not.
    writes: bool,
    /// The output not yet out, held as GNU sed's block-buffered standard
    /// output holds it unless -u, so a file it cannot read is named ahead
    /// of what it wrote since the last whole block.
    held: Option<Held>,
}

impl Sed {
    /// What the script wrote since the last call, to `out` as its standard
    /// output lets it go; `end` flushes it all.
    fn hand_on(&mut self, out: &mut Vec<u8>, end: bool) {
        let Some(held) = &mut self.held else {
            self.machine.hand_on(out);
            return;
        };
        let mut fresh = Vec::new();
        self.machine.hand_on(&mut fresh);
        held.put(&fresh, out);
        if end {
            held.flush(out);
        }
    }
}

pub(crate) fn open(config: &[u8]) -> Result<Box<dyn Stream>, StreamError> {
    let config: Config = parse_config(config)?;
    let pieces = config
        .pieces
        .into_iter()
        .map(|piece| Piece {
            text: piece.text,
            file: piece.file,
        })
        .collect();
    let syntax = Syntax {
        extended: config.extended,
        utf8: config.utf8,
        posix: config.posix,
        sandbox: config.sandbox,
        null_data: config.null_data,
        debug: config.debug,
    };
    let (machine, writes) = match compile(pieces, syntax) {
        Ok(program) => {
            let writes = !program.wfiles.is_empty();
            let mut inputs: Vec<Input> = config
                .inputs
                .into_iter()
                .enumerate()
                .map(|(at, name)| Input {
                    name,
                    opening: Opening::Operand(at + 1),
                })
                .collect();
            if inputs.is_empty() && !config.in_place {
                inputs.push(Input {
                    name: b"-".to_vec(),
                    opening: Opening::Name,
                });
            }
            let opts = Options {
                quiet: config.quiet,
                separate: config.separate,
                in_place: config.in_place,
                line_length: line_length(config.line_length.as_deref()),
                utf8: config.utf8,
                cwd: config.cwd,
                delimiter: if config.null_data { 0 } else { b'\n' },
                posix: config.posix,
                follow: config.follow_symlinks,
                suffix: config.suffix.filter(|suffix| !suffix.is_empty()),
                debug: config.debug,
            };
            (Machine::new(program, opts, inputs, config.paths), writes)
        }
        Err((refusal, wfiles)) => {
            let writes = !wfiles.is_empty();
            (Machine::refusing(refusal, wfiles, config.cwd), writes)
        }
    };
    let held = (!config.unbuffered).then(Held::default);
    Ok(Box::new(Sed {
        machine,
        writes,
        held,
    }))
}

impl Stream for Sed {
    fn feed(&mut self, _input: &[u8], _out: &mut Vec<u8>) -> Result<(), StreamError> {
        Err(StreamError::new("sed reads its input through requests"))
    }

    fn finish(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.hand_on(out, true);
        Ok(())
    }

    fn busy(&self) -> bool {
        self.machine.io.idle() && (!self.machine.done() || !self.machine.out.is_empty())
    }

    fn drain(&mut self, out: &mut Vec<u8>) -> Result<(), StreamError> {
        self.machine.run(DRAIN_STEPS);
        let waits = self.machine.waits();
        self.hand_on(out, waits);
        Ok(())
    }

    fn cancel(&mut self) -> bool {
        self.machine.cancel()
    }

    fn status(&self) -> i32 {
        self.machine.status()
    }

    fn metadata(&self, out: &mut Vec<u8>) {
        out.extend_from_slice(if self.writes {
            b"{\"writes\":true}"
        } else {
            b"{\"writes\":false}"
        });
    }

    fn take_stderr(&mut self, err: &mut Vec<u8>) {
        self.machine.take_stderr(err);
    }

    fn has_stderr(&self) -> bool {
        self.machine.has_stderr()
    }

    fn request(&mut self, data: &mut Vec<u8>) -> Option<Vec<u8>> {
        self.machine.io.take(data)
    }

    fn respond(
        &mut self,
        reply: &[u8],
        data: &[u8],
        _out: &mut Vec<u8>,
    ) -> Result<(), StreamError> {
        self.machine.answer(reply, data).map_err(StreamError::new)
    }
}
