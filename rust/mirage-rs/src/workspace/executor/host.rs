//! What the Python and wasm bindings share: the holder a shell waits in
//! while a task runs on it, and the engine's answers as items, each shape
//! spelled once for both hosts.

use std::sync::Arc;

use super::codec::Item;
use super::control::{Control, Unwound};
use super::declare::Declared;
use super::shell::Shell;
use super::write::Fault;
use super::{Diagnostic, Signal};
use crate::workspace::expand::arith;
use crate::workspace::expand::{Field, marked};
use crate::workspace::session::task::Expanded;
use crate::workspace::session::{Value, Var};

/// A session's shell as a binding holds it: its own until a task takes
/// it, the bytes its records held then standing in for the memory count.
pub struct Held {
    shell: Option<Shell>,
    /// The positional parameters and calls its last frame set, while a task
    /// runs on it.
    positional: Arc<Vec<Vec<u8>>>,
    calls: Arc<Vec<Vec<Vec<u8>>>>,
    parked: usize,
    closed: bool,
}

impl Held {
    pub fn new(shell: Shell) -> Self {
        Self {
            shell: Some(shell),
            positional: Arc::default(),
            calls: Arc::default(),
            parked: 0,
            closed: false,
        }
    }

    /// The shell, None while a task runs on it.
    pub fn shell(&self) -> Option<&Shell> {
        self.shell.as_ref()
    }

    pub fn shell_mut(&mut self) -> Option<&mut Shell> {
        self.shell.as_mut()
    }

    /// Hand the shell to a task, None when one already has it.
    pub fn take(&mut self) -> Option<Shell> {
        let shell = self.shell.take()?;
        self.positional = Arc::clone(&shell.positional);
        self.calls = Arc::clone(&shell.calls);
        self.parked = shell.vars.held();
        Some(shell)
    }

    /// The shell back from the task that ran on it, with the parameters its
    /// owner last set: the host sends them again only when they change, and
    /// the lists the task ran set those of the functions they called.
    pub fn give_back(&mut self, mut shell: Shell) {
        shell.positional = std::mem::take(&mut self.positional);
        shell.calls = std::mem::take(&mut self.calls);
        self.shell = Some(shell);
    }

    /// Drop the shell for good, as its owner ends it: nothing runs on it
    /// again and it holds no bytes.
    pub fn close(&mut self) {
        self.shell = None;
        self.parked = 0;
        self.closed = true;
    }

    /// Whether `close` ended the shell.
    pub fn closed(&self) -> bool {
        self.closed
    }

    /// The bytes every record holds, names and values; while a task runs,
    /// what they held as it started.
    pub fn held(&self) -> usize {
        self.shell
            .as_ref()
            .map_or(self.parked, |shell| shell.vars.held())
    }
}

/// A value: text, or a map from index or key to element.
pub fn value_out(value: &Value) -> Item {
    match value {
        Value::Scalar(text) => Item::text(text),
        Value::Indexed(array) => Item::Map(
            array
                .iter()
                .map(|(index, element)| (Item::Big(index), Item::text(element)))
                .collect(),
        ),
        Value::Assoc(map) => Item::Map(
            map.iter()
                .map(|(key, element)| (Item::text(key), Item::text(element)))
                .collect(),
        ),
    }
}

/// A record: the value, none for declared but unset, the cluster
/// `declare -p` prints (`a`/`A` leading for an array), and a managed
/// variable's pointer (source, reference, key, eager).
pub fn record_out(var: &Var) -> Item {
    let managed = Item::opt(var.managed.as_ref(), |managed| {
        Item::tuple([
            Item::text(&managed.source),
            Item::text(&managed.reference),
            Item::text(&managed.key),
            Item::Bool(managed.eager),
        ])
    });
    Item::tuple([
        Item::opt(var.value.as_ref(), value_out),
        Item::text(var.cluster()),
        managed,
    ])
}

/// How a list ran, or a construct ended, as a tag and its levels.
fn unwound_out(unwound: Unwound) -> (&'static str, u32) {
    match unwound {
        Unwound::None => ("", 0),
        Unwound::Break(levels) => ("break", levels),
        Unwound::Continue(levels) => ("continue", levels),
        Unwound::Stop => ("stop", 0),
    }
}

/// A list's way out, from its tag and levels as a host names them.
pub fn unwound_in(tag: &str, levels: u32) -> Result<Unwound, String> {
    Ok(match tag {
        "" => Unwound::None,
        "break" => Unwound::Break(levels),
        "continue" => Unwound::Continue(levels),
        "stop" => Unwound::Stop,
        other => return Err(format!("no way out {other}")),
    })
}

/// What a construct came to: the line refusing it, its failure, and the
/// tag and levels of what goes on unwinding.
fn control_out(control: &Control) -> Item {
    let (tag, levels) = unwound_out(control.unwound);
    Item::tuple([
        Item::text(&control.said),
        Item::Bool(control.failed),
        Item::text(tag),
        Item::int(levels),
        Item::opt(control.pending.as_ref(), |piped| {
            Item::list(piped.iter().map(|&status| Item::int(status)))
        }),
        Item::opt(control.status, Item::int),
    ])
}

/// An arithmetic error, tagged.
pub fn arith_error(error: &arith::Error) -> Item {
    match error {
        arith::Error::Arith {
            reason,
            expression,
            token,
            subscript,
        } => Item::tuple([
            Item::text("arith"),
            Item::text(reason),
            Item::text(expression),
            Item::opt(token.as_ref(), Item::text),
            Item::Bool(*subscript),
        ]),
        arith::Error::Readonly { name, subscript } => Item::tuple([
            Item::text("readonly"),
            Item::text(name),
            Item::Bool(*subscript),
        ]),
        arith::Error::Unbound(name) => Item::tuple([Item::text("unbound"), Item::text(name)]),
        arith::Error::Halt { subscript } => {
            Item::tuple([Item::text("halt"), Item::Bool(*subscript)])
        }
    }
}

/// Why an operation stopped, tagged, which each host maps to its own
/// errors.
pub fn fault_out(fault: &Fault) -> Item {
    match fault {
        Fault::Hidden(name) => Item::tuple([Item::text("hidden"), Item::text(name)]),
        Fault::Readonly { name, subscript } => Item::tuple([
            Item::text("readonly"),
            Item::text(name),
            Item::Bool(*subscript),
        ]),
        Fault::Arith(error) => Item::tuple([Item::text("arith"), arith_error(error)]),
        Fault::Signal(Signal::Exit {
            status,
            stderr,
            contained,
        }) => Item::tuple([
            Item::text("exit"),
            Item::int(*status),
            Item::Raw(stderr.clone()),
            Item::int(*contained),
        ]),
        Fault::Signal(Signal::Discard { stderr, contained }) => Item::tuple([
            Item::text("discard"),
            Item::Raw(stderr.clone()),
            Item::int(*contained),
        ]),
        Fault::Bad { text, fixed } => {
            Item::tuple([Item::text("bad"), Item::text(text), Item::Bool(*fixed)])
        }
        Fault::Memory => Item::tuple([Item::text("memory")]),
        Fault::Host(what) => Item::tuple([Item::text("host"), Item::text(what)]),
    }
}

/// Fields as the hosts' globbing reads them, each quoted glob character
/// under its mark.
pub fn fields_out(fields: &[Field]) -> Item {
    Item::list(fields.iter().map(|field| Item::Text(marked(&field.0))))
}

/// An expansion's result: fields, text, or runs of text each quoted or
/// live.
pub fn expanded_out(expanded: &Expanded) -> Item {
    match expanded {
        Expanded::Fields(fields) => fields_out(fields),
        Expanded::Text(text) => Item::text(text),
        Expanded::Declared(declared) => Item::tuple(declared_out(declared)),
        Expanded::Control(control) => control_out(control),
        Expanded::Unset(unset) => {
            let [pieces, status] = declared_out(&unset.said);
            Item::tuple([
                pieces,
                status,
                Item::Bool(unset.remove_function),
                Item::opt(unset.tracked.as_deref(), Item::text),
            ])
        }
        Expanded::Runs(runs) => Item::list(
            runs.iter()
                .map(|(text, quoted)| Item::tuple([Item::text(text), Item::Bool(*quoted)])),
        ),
    }
}

/// What a builtin said, then its status.
fn declared_out(declared: &Declared) -> [Item; 2] {
    [
        Item::list(
            declared.pieces.iter().map(|(failed, piece)| {
                Item::tuple([Item::Bool(*failed), Item::Raw(piece.clone())])
            }),
        ),
        Item::int(declared.status),
    ]
}

/// How an expansion ended: `("ok", answer)`, or the fault it stopped on.
pub fn result_out(result: &Result<Expanded, Fault>) -> Item {
    match result {
        Ok(done) => Item::tuple([Item::text("ok"), expanded_out(done)]),
        Err(fault) => fault_out(fault),
    }
}

/// How a write ended: `("ok", value)`, or the fault it stopped on.
pub fn wrote_out(result: &Result<i64, Fault>) -> Item {
    match result {
        Ok(value) => Item::tuple([Item::text("ok"), Item::Big(*value)]),
        Err(fault) => fault_out(fault),
    }
}

/// What an operation said on the way, text or raw bytes.
pub fn diagnostics_out(diagnostics: &[Diagnostic]) -> Item {
    Item::list(diagnostics.iter().map(|diagnostic| match diagnostic {
        Diagnostic::Text(text) => Item::text(text),
        Diagnostic::Bytes(bytes) => Item::Raw(bytes.clone()),
    }))
}

/// A `$RANDOM` read: the draw, none once RANDOM is not special, or the
/// error of a seed that does not evaluate.
pub fn random_out(drawn: &Result<Option<u32>, arith::Error>) -> Item {
    match drawn {
        Ok(drawn) => Item::opt(*drawn, Item::int),
        Err(error) => arith_error(error),
    }
}

/// The scalar an array conversion keeps as element 0, none when there is
/// none, or `("error", error)` for a seed that does not evaluate.
pub fn conversion_out(kept: &Result<Option<Vec<u8>>, arith::Error>) -> Item {
    match kept {
        Ok(text) => Item::opt(text.as_ref(), Item::text),
        Err(error) => Item::tuple([Item::text("error"), arith_error(error)]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::session::Store;

    #[test]
    fn a_shell_comes_back_with_the_parameters_its_owner_set() {
        let mut shell = Shell::new(Store::new(Arc::new(|| 1)));
        shell.positional = Arc::new(vec![b"top".to_vec()]);
        let mut held = Held::new(shell);
        let mut lent = held.take().unwrap();
        lent.positional = Arc::default();
        lent.calls = Arc::new(vec![vec![b"1".to_vec(), b"2".to_vec()]]);
        lent.status = 3;
        held.give_back(lent);
        let shell = held.shell().unwrap();
        assert_eq!(shell.params(), [b"top".to_vec()]);
        assert_eq!(shell.status, 3);
    }
}
