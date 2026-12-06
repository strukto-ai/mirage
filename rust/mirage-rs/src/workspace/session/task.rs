//! A shell operation its host drives: an expansion runs as a future that
//! owns its shell, and each time it waits on the host it hands over one
//! request, which the host answers before stepping it again. A request
//! that needs the shell's state carries a copy of it, a child shell for a
//! substitution and a read-only fork for a pause, so the host never
//! reaches the shell a task holds. A session write asks the host nothing
//! and runs at once.

use std::borrow::Cow;
use std::cell::RefCell;
use std::future::{Future, poll_fn};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::pin::Pin;
use std::rc::Rc;
use std::sync::Arc;
use std::task::{Context, Poll, Waker};

use crate::commands::builtin::utils::integer::parse_decimal;
use crate::constants::FLUSH;
use crate::shell::parse::Tree;
use crate::workspace::executor::Diagnostic;
use crate::workspace::executor::builtin::{Unset, Unsetting, run_let, run_unset};
use crate::workspace::executor::control::{
    Construct, Control, FilterStream, ListRun, Ran, Runs, run_construct,
};
use crate::workspace::executor::declare::{
    Declaration, Declared, Marking, run_declaration, run_marking,
};
use crate::workspace::executor::shell::Shell;
use crate::workspace::executor::write::{Fault, Writer, element_reference};
use crate::workspace::expand::{Expander, Field, Host, Substitution};
use crate::workspace::session::{Assigned, Store, Value};

/// What a running operation asks its host.
pub enum Ask {
    /// Run `body` in `shell`, a child shell, and capture its output;
    /// for `$(< file)` read the file `read` names, the fields its name
    /// expanded to already (any but one is an ambiguous redirect).
    Substitute {
        shell: Shell,
        body: Vec<u8>,
        node: usize,
        span: Option<(usize, usize)>,
        read: Option<Vec<Field>>,
    },
    /// Start `node`'s process substitution in `shell` and name its pipe.
    ProcessSubstitution { shell: Shell, node: usize },
    /// Expand a subscript given as text; `shell` is the operation's own,
    /// moved to the host for it and handed back with the answer.
    Subscript { shell: Shell, text: Vec<u8> },
    /// Run the statements of list `list`, `test` when its status decides
    /// a branch; `shell` is the construct's own, handed back with the
    /// answer.
    Run { shell: Shell, run: ListRun },
    /// Whether the statement `node` may run inside its construct as the
    /// command `name` on its expanded `words`; `shell` is the construct's
    /// own, handed back with the answer.
    /// A statement of a function body run inside the construct has no
    /// node.
    Admit {
        shell: Shell,
        name: Vec<u8>,
        words: Vec<Vec<u8>>,
        node: Option<usize>,
    },
    /// Whether the statement `node` may run inside its construct as a
    /// call of the function `name` on its expanded `words`, and the
    /// definition it runs; `shell` is the construct's own, handed back
    /// with the answer. A call in a substitution run inside the construct
    /// has no node.
    Call {
        shell: Shell,
        name: Vec<u8>,
        words: Vec<Vec<u8>>,
        node: Option<usize>,
    },
    /// The stream the pipeline stage `node` runs as inside its construct,
    /// the command `name` on its expanded `words`, when it reads nothing
    /// but its standard input and may run there; `shell` is the
    /// construct's own, handed back with the answer. A stage in a
    /// substitution run inside the construct has no node.
    Stream {
        shell: Shell,
        name: Vec<u8>,
        words: Vec<Vec<u8>>,
        node: Option<usize>,
    },
    /// How a pipeline stage's `stream` comes out over `input`, its
    /// standard input, run whole (`run_filter`), for a host whose shell
    /// runs no stream of its own. The host runs nothing else to answer.
    Filter {
        stream: FilterStream,
        input: Vec<u8>,
    },
    /// The next line of the construct's input, read off it, when all of it
    /// has arrived. The host runs nothing to answer.
    Read,
    /// Land what the statements a construct ran itself wrote on stdout,
    /// where the construct's output goes, after what it wrote before.
    /// `view` is the session as the construct has left it, as a pause's.
    Land { stdout: Vec<u8>, view: Store },
    /// A long piece of work has run a while; the host lets others run, or
    /// stops the operation, before it goes on. `view` is the session as the
    /// work has left it so far, which whatever the host runs meanwhile reads
    /// (a call forking the session) while the operation holds the shell.
    Pause { view: Store },
}

/// The host's answer to an `Ask`.
pub enum Answer {
    /// How a command substitution ran, and the host's clock when it ended
    /// in epoch microseconds (0 for none), which the words after it read.
    Substituted {
        ran: Substitution,
        now_us: i64,
    },
    Path(Vec<u8>, Option<u32>),
    /// The host let others run. `now_us` is the time it went on at, in
    /// epoch microseconds (0 for none), and `waiting` whether something
    /// waits for the host to run the next statement (a signal's trap).
    /// `hidden` holds the names and the patterns a profile the session took
    /// on meanwhile hides, which the statements after read as unset.
    Resumed {
        now_us: i64,
        waiting: bool,
        hidden: Option<(Vec<String>, Vec<String>)>,
    },
    /// The subscript's text, None when the host failed, and the shell it
    /// held meanwhile.
    Subscripted {
        shell: Box<Shell>,
        text: Option<Vec<u8>>,
    },
    /// How a list ran, and the shell the host held meanwhile.
    Ran {
        shell: Box<Shell>,
        ran: Ran,
    },
    /// Whether a command may run inside its construct, None when the host
    /// failed to say, which stops the construct, and the shell the host
    /// held meanwhile. An admitted command no policy `watched` lets every
    /// command of its name run without asking until the host runs
    /// something.
    Admitted {
        shell: Box<Shell>,
        admitted: Option<bool>,
        watched: bool,
    },
    /// The definition a call runs inside its construct, None for the
    /// host to run the statement, or None outright when the host failed
    /// to say, which stops the construct; and the shell the host held
    /// meanwhile. A definition no policy `watched` runs every call of its
    /// name without asking until the host runs something.
    /// `outside` is what the session holds beside its variables as a call
    /// counts it under `max_env`: functions, aliases and every frame's
    /// positional parameters.
    Called {
        shell: Box<Shell>,
        source: Option<Option<Vec<u8>>>,
        watched: bool,
        outside: usize,
    },
    /// The stream a pipeline stage runs as inside its construct, None for
    /// the host to run the statement, or None outright when the host
    /// failed to say, which stops the construct; and the shell the host
    /// held meanwhile. A stream no policy `watched` runs every stage of
    /// its name and words without asking, while the environment it was
    /// handed stays, until the host runs something.
    Streamed {
        shell: Box<Shell>,
        stream: Option<Option<FilterStream>>,
        watched: bool,
    },
    /// A filter's status and what it wrote, None for the host to run the
    /// statement.
    Filtered(Option<(i32, Vec<u8>)>),
    /// The line read, None when the construct's `read` waits for it.
    Read(Option<Vec<u8>>),
    /// The host landed what was written.
    Landed,
    /// The host could not do it; the operation stops with this.
    Failed(Fault),
}

/// The slices of work between two pauses that reach the host: each
/// slice is a glob matcher's drain or a run of characters, and a value
/// operator over many small values pauses once per value.
const PAUSE_SLICES: u32 = 16;

#[derive(Default)]
struct Slot {
    asked: Option<Ask>,
    answer: Option<Answer>,
    slices: u32,
    /// The commands no policy watches, which run without asking: until the
    /// host runs something (`quiet`), nothing that decides a command's
    /// admission can change.
    unwatched: Vec<Vec<u8>>,
    /// The functions no policy watches, each by its name, the definition
    /// a call runs and the host's `outside` for it, as `unwatched`.
    called: Vec<(Vec<u8>, Rc<[u8]>, usize)>,
    /// The streams no policy watches, as `unwatched`, each by its
    /// command's name and words and the environment it was handed, which
    /// its configuration reads (a locale).
    streams: Vec<Kept>,
    /// The host failed what it was asked and holds the error it raises once
    /// the operation ends (a cancel's, say), so it runs no list after.
    failed: bool,
    /// What the statements run here wrote on stdout that the host has yet
    /// to land.
    wrote: Vec<u8>,
    /// What a profile the session took on while the host let others run
    /// hides, for the next statement run here to take on.
    hidden: Option<(Vec<String>, Vec<String>)>,
    /// A signal's trap waits for the statement running to end, as a pause
    /// in its expansion heard: the host runs the next statement.
    waiting: bool,
}

/// A stream the host named for a command's name and words, kept with a
/// hash of the environment it was handed (`environment`).
type Kept = (Vec<u8>, Vec<Vec<u8>>, u64, Rc<FilterStream>);

/// Whether the host ran nothing to answer: it read a line off the input,
/// ran a filter over a stage's input, or let a command, a call or a stream
/// no policy watches run.
fn quiet(answer: &Answer) -> bool {
    matches!(
        answer,
        Answer::Read(_)
            | Answer::Filtered(_)
            | Answer::Admitted {
                admitted: Some(true),
                watched: false,
                ..
            }
            | Answer::Called {
                source: Some(Some(_)),
                watched: false,
                ..
            }
            | Answer::Streamed {
                stream: Some(Some(_)),
                watched: false,
                ..
            }
    )
}

/// A hash of the environment a command is handed, `exported`, which a kept
/// stream's configuration reads (a locale).
fn environment(exported: &[(&str, &[u8])]) -> u64 {
    let mut hasher = DefaultHasher::new();
    exported.hash(&mut hasher);
    hasher.finish()
}

/// The operation's side of its host.
#[derive(Clone)]
pub struct Line {
    slot: Rc<RefCell<Slot>>,
}

impl Line {
    async fn ask(&self, ask: Ask) -> Answer {
        let mut ask = Some(ask);
        let answer = poll_fn(|_| {
            let mut slot = self.slot.borrow_mut();
            if let Some(ask) = ask.take() {
                slot.asked = Some(ask);
                return Poll::Pending;
            }
            slot.answer.take().map_or(Poll::Pending, Poll::Ready)
        })
        .await;
        let mut slot = self.slot.borrow_mut();
        slot.failed |= matches!(answer, Answer::Failed(_));
        if !quiet(&answer) {
            slot.unwatched.clear();
            slot.called.clear();
            slot.streams.clear();
        }
        drop(slot);
        answer
    }

    /// Hand the host what was written here, before it runs anything or
    /// lets others run, so what it writes comes after.
    async fn landed(&self, shell: &Shell) -> Result<(), Fault> {
        let stdout = std::mem::take(&mut self.slot.borrow_mut().wrote);
        if stdout.is_empty() {
            return Ok(());
        }
        let view = shell.vars.fork();
        match self.ask(Ask::Land { stdout, view }).await {
            Answer::Landed => Ok(()),
            Answer::Failed(fault) => Err(fault),
            _ => Err(Fault::Host("an answer that is no landing")),
        }
    }
}

/// What an operation holds while its shell is lent to the host, which
/// hands that shell back with its answer: a shell sharing no records, so
/// a write the host lands on the lent one copies none of them.
fn stand_in() -> Shell {
    Shell::new(Store::new(Arc::new(|| 0)))
}

impl Host for Line {
    async fn subscript(&mut self, shell: &mut Shell, text: &[u8]) -> Result<Vec<u8>, Fault> {
        self.landed(shell).await?;
        self.hide(shell);
        let lent = std::mem::replace(shell, stand_in());
        let ask = Ask::Subscript {
            shell: lent,
            text: text.to_vec(),
        };
        match self.ask(ask).await {
            Answer::Subscripted { shell: back, text } => {
                *shell = *back;
                text.ok_or(Fault::Host("the host failed a subscript"))
            }
            Answer::Failed(fault) => Err(fault),
            _ => Err(Fault::Host("an answer that is no subscript")),
        }
    }

    async fn substitute(
        &mut self,
        shell: &mut Shell,
        body: &[u8],
        node: usize,
        span: Option<(usize, usize)>,
        read: Option<&[Field]>,
    ) -> Result<Substitution, Fault> {
        self.landed(shell).await?;
        self.hide(shell);
        let ask = Ask::Substitute {
            shell: shell.subshell(),
            body: body.to_vec(),
            node,
            span,
            read: read.map(<[Field]>::to_vec),
        };
        match self.ask(ask).await {
            Answer::Substituted { ran, now_us } => {
                shell.vars.set_now(now_us);
                Ok(ran)
            }
            Answer::Failed(fault) => Err(fault),
            _ => Err(Fault::Host("an answer that is no substitution")),
        }
    }

    async fn process_substitution(
        &mut self,
        shell: &mut Shell,
        node: usize,
    ) -> Result<Vec<u8>, Fault> {
        self.landed(shell).await?;
        self.hide(shell);
        match self
            .ask(Ask::ProcessSubstitution {
                shell: shell.subshell(),
                node,
            })
            .await
        {
            Answer::Path(path, pid) => {
                shell.last_job = pid;
                Ok(path)
            }
            Answer::Failed(fault) => Err(fault),
            _ => Err(Fault::Host("an answer that is no path")),
        }
    }

    async fn pause(&mut self, shell: &Shell) -> Result<(), Fault> {
        let due = {
            let mut slot = self.slot.borrow_mut();
            slot.slices += 1;
            slot.slices % PAUSE_SLICES == 0
        };
        if !due {
            return Ok(());
        }
        self.landed(shell).await?;
        match self
            .ask(Ask::Pause {
                view: shell.vars.fork(),
            })
            .await
        {
            Answer::Resumed {
                waiting, hidden, ..
            } => {
                self.keep_hidden(hidden);
                self.slot.borrow_mut().waiting |= waiting;
                Ok(())
            }
            Answer::Failed(fault) => Err(fault),
            _ => Err(Fault::Host("an answer that is no resumption")),
        }
    }
}

impl Line {
    /// Keep what a profile taken on during a pause hides, for `hide`.
    fn keep_hidden(&self, hidden: Option<(Vec<String>, Vec<String>)>) {
        if hidden.is_some() {
            self.slot.borrow_mut().hidden = hidden;
        }
    }
}

impl Runs for Line {
    async fn run(&mut self, shell: &mut Shell, run: ListRun) -> Result<Ran, Fault> {
        if self.slot.borrow().failed {
            return Err(Fault::Host("the host failed before the list"));
        }
        self.landed(shell).await?;
        self.hide(shell);
        let lent = std::mem::replace(shell, stand_in());
        match self.ask(Ask::Run { shell: lent, run }).await {
            Answer::Ran { shell: back, ran } => {
                *shell = *back;
                Ok(ran)
            }
            Answer::Failed(fault) => Err(fault),
            _ => Err(Fault::Host("an answer that is no run")),
        }
    }

    async fn admit(
        &mut self,
        shell: &mut Shell,
        name: &[u8],
        words: &[Vec<u8>],
        node: Option<usize>,
    ) -> Result<bool, Fault> {
        if self.slot.borrow().unwatched.iter().any(|held| held == name) {
            return Ok(true);
        }
        let lent = std::mem::replace(shell, stand_in());
        let ask = Ask::Admit {
            shell: lent,
            name: name.to_vec(),
            words: words.to_vec(),
            node,
        };
        match self.ask(ask).await {
            Answer::Admitted {
                shell: back,
                admitted,
                watched,
            } => {
                *shell = *back;
                let admitted =
                    admitted.ok_or(Fault::Host("the host failed a command's admission"))?;
                if admitted && !watched {
                    self.slot.borrow_mut().unwatched.push(name.to_vec());
                }
                Ok(admitted)
            }
            Answer::Failed(fault) => Err(fault),
            _ => Err(Fault::Host("an answer that is no admission")),
        }
    }

    async fn call(
        &mut self,
        shell: &mut Shell,
        name: &[u8],
        words: &[Vec<u8>],
        node: Option<usize>,
    ) -> Result<Option<Rc<[u8]>>, Fault> {
        // `FUNCNEST`, which a call run here can set, limits the next.
        let held = self
            .slot
            .borrow()
            .called
            .iter()
            .find(|(held, ..)| held == name && shell.vars.record("FUNCNEST").is_none())
            .map(|(_, source, outside)| (Rc::clone(source), *outside));
        let (source, outside) = match held {
            Some(held) => held,
            None => {
                let lent = std::mem::replace(shell, stand_in());
                let ask = Ask::Call {
                    shell: lent,
                    name: name.to_vec(),
                    words: words.to_vec(),
                    node,
                };
                match self.ask(ask).await {
                    Answer::Called {
                        shell: back,
                        source,
                        watched,
                        outside,
                    } => {
                        *shell = *back;
                        let source = source.ok_or(Fault::Host("the host failed a call"))?;
                        let Some(source) = source.map(Rc::<[u8]>::from) else {
                            return Ok(None);
                        };
                        if !watched {
                            self.slot.borrow_mut().called.push((
                                name.to_vec(),
                                Rc::clone(&source),
                                outside,
                            ));
                        }
                        (source, outside)
                    }
                    Answer::Failed(fault) => return Err(fault),
                    _ => return Err(Fault::Host("an answer that is no call")),
                }
            }
        };
        let mut writer = Writer::of(shell, None);
        writer.outside = outside;
        let args = words.iter().map(|word| word.len() + 1).sum();
        Ok(writer.fits(0, args).then_some(source))
    }

    async fn stream(
        &mut self,
        shell: &mut Shell,
        name: &[u8],
        words: &[Vec<u8>],
        node: Option<usize>,
    ) -> Result<Option<Rc<FilterStream>>, Fault> {
        let environ = environment(&shell.vars.exported());
        let held = self
            .slot
            .borrow()
            .streams
            .iter()
            .find(|(held, said, kept, _)| held == name && said == words && *kept == environ)
            .map(|(.., stream)| Rc::clone(stream));
        if held.is_some() {
            return Ok(held);
        }
        let lent = std::mem::replace(shell, stand_in());
        let ask = Ask::Stream {
            shell: lent,
            name: name.to_vec(),
            words: words.to_vec(),
            node,
        };
        match self.ask(ask).await {
            Answer::Streamed {
                shell: back,
                stream,
                watched,
            } => {
                *shell = *back;
                let stream = stream.ok_or(Fault::Host("the host failed a stream"))?;
                let Some(stream) = stream.map(Rc::new) else {
                    return Ok(None);
                };
                if !watched {
                    let environ = environment(&shell.vars.exported());
                    self.slot.borrow_mut().streams.push((
                        name.to_vec(),
                        words.to_vec(),
                        environ,
                        Rc::clone(&stream),
                    ));
                }
                Ok(Some(stream))
            }
            Answer::Failed(fault) => Err(fault),
            _ => Err(Fault::Host("an answer that is no stream")),
        }
    }

    async fn filter(
        &mut self,
        _shell: &mut Shell,
        stream: &FilterStream,
        input: Vec<u8>,
    ) -> Result<Option<(i32, Vec<u8>)>, Fault> {
        let ask = Ask::Filter {
            stream: stream.clone(),
            input,
        };
        match self.ask(ask).await {
            Answer::Filtered(ran) => Ok(ran),
            Answer::Failed(fault) => Err(fault),
            _ => Err(Fault::Host("an answer that is no filter")),
        }
    }

    async fn read(&mut self) -> Result<Option<Vec<u8>>, Fault> {
        match self.ask(Ask::Read).await {
            Answer::Read(line) => Ok(line),
            Answer::Failed(fault) => Err(fault),
            _ => Err(Fault::Host("an answer that is no line")),
        }
    }

    async fn turn(&mut self, shell: &mut Shell) -> Result<bool, Fault> {
        let due = {
            let mut slot = self.slot.borrow_mut();
            slot.slices += 1;
            slot.slices % PAUSE_SLICES == 0
        };
        if !due {
            return Ok(false);
        }
        self.landed(shell).await?;
        match self
            .ask(Ask::Pause {
                view: shell.vars.fork(),
            })
            .await
        {
            Answer::Resumed {
                now_us,
                waiting,
                hidden,
            } => {
                shell.vars.set_now(now_us);
                self.keep_hidden(hidden);
                self.slot.borrow_mut().waiting = false;
                Ok(waiting)
            }
            Answer::Failed(fault) => Err(fault),
            _ => Err(Fault::Host("an answer that is no resumption")),
        }
    }

    fn hide(&mut self, shell: &mut Shell) {
        if let Some((names, patterns)) = self.slot.borrow_mut().hidden.take() {
            shell.vars.hide_vars(&names, &patterns);
        }
    }

    fn waiting(&mut self) -> bool {
        std::mem::take(&mut self.slot.borrow_mut().waiting)
    }

    async fn write(&mut self, shell: &Shell, bytes: Vec<u8>) -> Result<(), Fault> {
        let full = {
            let mut slot = self.slot.borrow_mut();
            slot.wrote.extend(bytes);
            slot.wrote.len() >= FLUSH
        };
        if full {
            self.landed(shell).await?;
        }
        Ok(())
    }
}

/// A running operation, its result once it ends.
pub struct Task<T> {
    future: Pin<Box<dyn Future<Output = T>>>,
    slot: Rc<RefCell<Slot>>,
    output: Option<T>,
}

impl<T: 'static> Task<T> {
    /// Start `run` against its host.
    pub fn new<F, R>(run: F) -> Self
    where
        F: FnOnce(Line) -> R,
        R: Future<Output = T> + 'static,
    {
        let slot = Rc::new(RefCell::new(Slot::default()));
        let line = Line {
            slot: Rc::clone(&slot),
        };
        Self {
            future: Box::pin(run(line)),
            slot,
            output: None,
        }
    }

    /// Run until the operation ends, None then, or asks its host.
    pub fn step(&mut self) -> Option<Ask> {
        if self.output.is_some() {
            return None;
        }
        match self
            .future
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
        {
            Poll::Ready(output) => {
                self.output = Some(output);
                None
            }
            Poll::Pending => self.slot.borrow_mut().asked.take(),
        }
    }

    /// Answer what the last step asked.
    pub fn answer(&mut self, answer: Answer) {
        self.slot.borrow_mut().answer = Some(answer);
    }

    /// The result, once `step` has answered None.
    pub fn output(&mut self) -> Option<T> {
        self.output.take()
    }
}

/// How a host reads a word.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// A command's argument: fields, each glob-ready.
    Fields,
    /// An argument bash reads as an assignment: one field a word, which
    /// neither splits nor globs.
    Assigned,
    /// A word where nothing splits.
    Text,
    /// An assignment's value.
    Assignment,
    /// A `case` or `[[ == ]]` pattern, as runs.
    Pattern,
    /// The right side of `[[ =~ ]]`.
    Regex,
    /// An arithmetic command's expression text, names left for the
    /// evaluator.
    Arith,
    /// The subscript of a `${x[...]}`, its key or index text, as a
    /// builtin's subscript given as text expands.
    Subscript,
}

impl std::str::FromStr for Mode {
    type Err = String;

    /// A mode as a host names it: `fields`, `assigned`, `text`,
    /// `assignment`, `pattern`, `regex`, `arith` or `subscript`.
    fn from_str(name: &str) -> Result<Self, String> {
        Ok(match name {
            "fields" => Mode::Fields,
            "assigned" => Mode::Assigned,
            "text" => Mode::Text,
            "assignment" => Mode::Assignment,
            "pattern" => Mode::Pattern,
            "regex" => Mode::Regex,
            "arith" => Mode::Arith,
            "subscript" => Mode::Subscript,
            other => return Err(format!("no expansion mode {other}")),
        })
    }
}

/// What an expansion produced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Expanded {
    Fields(Vec<Field>),
    Text(Vec<u8>),
    Runs(Vec<(Vec<u8>, bool)>),
    Declared(Declared),
    Unset(Unset),
    Control(Control),
}

/// An operation's end: the shell it ran on, its result, and what it left
/// for the statement's stderr.
pub struct Ended<T> {
    pub shell: Shell,
    pub result: Result<T, Fault>,
    pub diagnostics: Vec<Diagnostic>,
}

impl<T> Ended<T> {
    /// The same end, its result's value made another.
    pub fn map<U>(self, f: impl FnOnce(T) -> U) -> Ended<U> {
        Ended {
            shell: self.shell,
            result: self.result.map(f),
            diagnostics: self.diagnostics,
        }
    }
}

/// Expand `node` of `tree` as `mode` says.
pub fn expand(shell: Shell, tree: Arc<Tree>, node: usize, mode: Mode) -> Task<Ended<Expanded>> {
    Task::new(move |mut line| async move {
        let mut shell = shell;
        let mut diagnostics = Vec::new();
        let result = {
            let room = shell.memory_room;
            let mut expander = Expander {
                shell: &mut shell,
                host: &mut line,
                tree: &tree,
                diagnostics: &mut diagnostics,
                room,
                ran: &[],
            };
            match mode {
                Mode::Fields => expander.fields(node).await.map(Expanded::Fields),
                Mode::Assigned => expander.assigned(node).await.map(Expanded::Fields),
                Mode::Text => expander.word_text(node).await.map(Expanded::Text),
                Mode::Assignment => expander.assignment(node).await.map(Expanded::Text),
                Mode::Pattern => expander.pattern_runs(node).await.map(Expanded::Runs),
                Mode::Regex => expander.regex(node).await.map(Expanded::Text),
                Mode::Arith => expander.arith(node).await.map(Expanded::Text),
                Mode::Subscript => expander.subscript(node).await.map(Expanded::Text),
            }
        };
        Ended {
            shell,
            result,
            diagnostics,
        }
    })
}

/// Run a compound command, the host running each list it picks.
pub fn control(
    shell: Shell,
    tree: Arc<Tree>,
    construct: Construct,
    statements: Vec<Option<Vec<(usize, usize)>>>,
) -> Task<Ended<Expanded>> {
    Task::new(move |mut line| async move {
        let mut shell = shell;
        let mut diagnostics = Vec::new();
        let ran = run_construct(
            &mut shell,
            &mut line,
            &tree,
            &mut diagnostics,
            construct,
            statements,
        )
        .await;
        let result = match (ran, line.landed(&shell).await) {
            (Ok(control), Ok(())) => Ok(Expanded::Control(control)),
            (Err(fault), _) | (Ok(_), Err(fault)) => Err(fault),
        };
        Ended {
            shell,
            result,
            diagnostics,
        }
    })
}

/// Run a `declare`, `typeset` or `local` statement.
pub fn declare(shell: Shell, declaration: Declaration) -> Task<Ended<Expanded>> {
    Task::new(move |mut line| async move {
        let mut shell = shell;
        let mut diagnostics = Vec::new();
        let result = run_declaration(&mut shell, &mut line, &mut diagnostics, &declaration)
            .await
            .map(Expanded::Declared);
        Ended {
            shell,
            result,
            diagnostics,
        }
    })
}

/// Run `export` or `readonly` on variables; with `functions`, only store
/// the literals of a `-f` line.
pub fn mark_names(shell: Shell, marking: Marking, functions: bool) -> Task<Ended<Expanded>> {
    Task::new(move |mut line| async move {
        let mut shell = shell;
        let mut diagnostics = Vec::new();
        let result = run_marking(&mut shell, &mut line, &mut diagnostics, &marking, functions)
            .map(Expanded::Declared);
        Ended {
            shell,
            result,
            diagnostics,
        }
    })
}

/// Run `let` on its words.
pub fn let_words(shell: Shell, words: Vec<Vec<u8>>) -> Task<Ended<Expanded>> {
    Task::new(move |_line| async move {
        let mut shell = shell;
        let mut diagnostics = Vec::new();
        let result = run_let(&mut shell, &mut diagnostics, &words).map(Expanded::Declared);
        Ended {
            shell,
            result,
            diagnostics,
        }
    })
}

/// Run `unset` on one operand.
pub fn unset_word(shell: Shell, unsetting: Unsetting) -> Task<Ended<Expanded>> {
    Task::new(move |mut line| async move {
        let mut shell = shell;
        let mut diagnostics = Vec::new();
        let result = run_unset(&mut shell, &mut line, &mut diagnostics, &unsetting)
            .await
            .map(Expanded::Unset);
        Ended {
            shell,
            result,
            diagnostics,
        }
    })
}

/// A session write the line asks for.
pub enum Write {
    Set {
        name: String,
        value: Value,
        follow_ref: bool,
        assigned: Option<Assigned>,
        added: Option<Vec<u8>>,
    },
    Unset {
        name: String,
        follow_ref: bool,
    },
    Mark {
        name: String,
        attr: Option<u8>,
        on: bool,
        follow_ref: bool,
    },
    /// An index resolved outside arithmetic (`a[i]=v`), what it assigns
    /// landed; the result is the index.
    Index {
        subscript: Vec<u8>,
    },
    /// An arithmetic command or `let` operand, its writes landed; the
    /// result is its value. `expand` for a `let` operand, whose subscripts
    /// expand as a value's do.
    Arith {
        text: Vec<u8>,
        expand: bool,
    },
    /// A value evaluated as an `-i` write coerces it (`declare -ni r=M`),
    /// `added` an integer `+=`'s text; the result is its value.
    Integer {
        text: Vec<u8>,
        added: Option<Vec<u8>>,
    },
    /// Whether a `name` / `name[sub]` reference is set (`test -v`), what
    /// its subscript assigns landed; the result is 1 or 0. `expanded` for
    /// a subscript the host already expanded, an associative key then
    /// taken verbatim.
    IsSet {
        reference: Vec<u8>,
        expanded: bool,
    },
    /// One element a builtin writes (`read 'a[k]'`); the result is the
    /// [`Element`] it came to.
    Element {
        name: String,
        subscript: Option<Vec<u8>>,
        value: Vec<u8>,
        append: bool,
    },
    /// Words appended at an indexed array's extent (`a+=(x y)`).
    Push {
        name: String,
        words: Vec<Vec<u8>>,
    },
    /// One element cleared (`unset 'a[i]'`), or every one when `every`
    /// (`a[@]` as typed); the result is the [`Element`] it came to.
    UnsetElement {
        name: String,
        subscript: Vec<u8>,
        every: bool,
    },
}

/// Run one session write on `shell`; an error a `RANDOM=` seed makes is a
/// warning when `warns`, raised otherwise. The result is the write's
/// value, and what it said on the way.
pub fn write(
    shell: &mut Shell,
    write: Write,
    warns: bool,
) -> (Result<i64, Fault>, Vec<Diagnostic>) {
    let mut diagnostics = Vec::new();
    let array = match &write {
        Write::IsSet { reference, .. } => element_reference(reference)
            .and_then(|(name, _)| shell.indexed(name))
            .map(Cow::into_owned),
        _ => None,
    };
    let mut writer = Writer::of(shell, warns.then_some(&mut diagnostics));
    let result = match write {
        Write::Set {
            name,
            value,
            follow_ref,
            assigned,
            added,
        } => writer
            .set(
                &name,
                value,
                follow_ref,
                assigned.as_ref(),
                added.as_deref(),
            )
            .map(|()| 0),
        Write::Unset { name, follow_ref } => writer.unset(&name, follow_ref).map(|()| 0),
        Write::Mark {
            name,
            attr,
            on,
            follow_ref,
        } => writer.mark(&name, attr, on, follow_ref).map(|()| 0),
        Write::Index { subscript } => writer.subscript_index(&subscript),
        Write::Arith { text, expand } => writer.arith(&text, expand),
        Write::IsSet {
            reference,
            expanded,
        } => writer.is_set(&reference, array, expanded).map(i64::from),
        Write::Element {
            name,
            subscript,
            value,
            append,
        } => writer
            .element(&name, subscript.as_deref(), &value, append)
            .map(|element| element as i64),
        Write::Push { name, words } => writer.push(&name, words).map(|()| 0),
        Write::UnsetElement {
            name,
            subscript,
            every,
        } => writer
            .unset_element(&name, &subscript, every)
            .map(|element| element as i64),
        Write::Integer { text, added } => writer
            .evaluate_integer(&text, added.as_deref())
            .map(|value| parse_decimal(&value).unwrap_or(0)),
    };
    (result, diagnostics)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::workspace::executor::control::Unwound;
    use crate::workspace::session::{Indexed, Slot, Store, Var};

    fn shell() -> Shell {
        let mut shell = Shell::new(Store::new(Arc::new(|| 1)));
        shell.vars.seed("x", Value::Scalar(b"a b".to_vec()));
        shell
    }

    #[test]
    fn an_expansion_asks_its_host_for_a_substitution() {
        let tree = Arc::new(crate::shell::parse::parse(b"echo $(hi)$x"));
        let word = (0..tree.nodes.len())
            .find(|&n| tree.kind(n) == "concatenation")
            .unwrap();
        let mut task = expand(shell(), Arc::clone(&tree), word, Mode::Fields);
        let Some(Ask::Substitute { body, shell, .. }) = task.step() else {
            panic!("expected a substitution");
        };
        assert_eq!(body, b"hi");
        assert_eq!(shell.vars.scalar("x"), Some(&b"a b"[..]));
        task.answer(Answer::Substituted {
            ran: Substitution {
                stdout: b"out\n".to_vec(),
                stderr: Vec::new(),
                status: 4,
            },
            now_us: 0,
        });
        assert!(task.step().is_none());
        let ended = task.output().unwrap();
        let Ok(Expanded::Fields(fields)) = ended.result else {
            panic!("expected fields");
        };
        let texts: Vec<Vec<u8>> = fields.iter().map(Field::text).collect();
        assert_eq!(texts, vec![b"outa".to_vec(), b"b".to_vec()]);
        assert_eq!(ended.shell.status, 4);
    }

    #[test]
    fn a_substitution_brings_the_time_it_ended_at_to_the_words_after_it() {
        let tree = Arc::new(crate::shell::parse::parse(b"echo $(sleep 2)$SECONDS"));
        let word = (0..tree.nodes.len())
            .find(|&n| tree.kind(n) == "concatenation")
            .unwrap();
        let mut shell = shell();
        shell.vars.set_clock(10_000_000, 10_000_000);
        let mut task = expand(shell, Arc::clone(&tree), word, Mode::Fields);
        let Some(Ask::Substitute { .. }) = task.step() else {
            panic!("expected a substitution");
        };
        task.answer(Answer::Substituted {
            ran: Substitution {
                stdout: Vec::new(),
                stderr: Vec::new(),
                status: 0,
            },
            now_us: 12_000_000,
        });
        assert!(task.step().is_none());
        let ended = task.output().unwrap();
        let Ok(Expanded::Fields(fields)) = ended.result else {
            panic!("expected fields");
        };
        let texts: Vec<Vec<u8>> = fields.iter().map(Field::text).collect();
        assert_eq!(texts, vec![b"2".to_vec()]);
    }

    #[test]
    fn a_list_run_lends_records_no_one_else_holds() {
        let mut shell = shell();
        shell
            .vars
            .seed("a", Value::Indexed(Indexed::dense([b"x".to_vec()])));
        let held: *const Var = shell.vars.record("a").unwrap();
        let construct = Construct::While {
            test: 0,
            body: 1,
            until: false,
        };
        let tree = Arc::new(crate::shell::parse::parse(b""));
        let mut task = control(shell, tree, construct, Vec::new());
        let Some(Ask::Run { mut shell, .. }) = task.step() else {
            panic!("expected a run");
        };
        assert!(
            shell
                .vars
                .put_element("a", &Slot::Index(1), Some(b"y".to_vec()), false)
        );
        let written: *const Var = shell.vars.record("a").unwrap();
        assert_eq!(held, written);
    }

    /// Drive `while [ $i -lt 40 ]; do i=$((i+1)); done`, answering each
    /// admission with `watched` and each list run the host is handed, and
    /// give back what it asked, in order, and the shell it left.
    fn drive_loop(watched: bool, line: &[u8]) -> (Vec<&'static str>, Shell) {
        let tree = crate::shell::parse::parse(line);
        let lists = tree
            .named_children(0)
            .map(|node| Some(vec![(node, 1)]))
            .collect();
        let mut shell = shell();
        shell.vars.seed("i", Value::Scalar(b"0".to_vec()));
        let construct = Construct::While {
            test: 0,
            body: 1,
            until: false,
        };
        let mut task = control(shell, Arc::new(tree), construct, lists);
        let mut asks = Vec::new();
        while let Some(ask) = task.step() {
            match ask {
                Ask::Admit { shell, .. } => {
                    asks.push("admit");
                    task.answer(Answer::Admitted {
                        shell: Box::new(shell),
                        admitted: Some(true),
                        watched,
                    });
                }
                Ask::Pause { .. } => {
                    asks.push("pause");
                    task.answer(Answer::Resumed {
                        now_us: 0,
                        waiting: false,
                        hidden: None,
                    });
                }
                Ask::Run { mut shell, .. } => {
                    asks.push("run");
                    shell.vars.seed("i", Value::Scalar(b"40".to_vec()));
                    let ran = Ran {
                        status: 0,
                        unwound: Unwound::None,
                        exiting: false,
                    };
                    task.answer(Answer::Ran {
                        shell: Box::new(shell),
                        ran,
                    });
                }
                _ => panic!("expected an admission, a pause or a run"),
            }
        }
        (asks, task.output().unwrap().shell)
    }

    #[test]
    fn a_test_no_policy_watches_runs_unasked_until_the_host_answers_anything() {
        let (asks, shell) = drive_loop(false, b"[ $i -lt 40 ]; i=$((i+1))");
        assert_eq!(shell.vars.scalar("i"), Some(&b"40"[..]));
        assert_eq!(asks.first(), Some(&"admit"));
        let pauses = asks.iter().filter(|&&ask| ask == "pause").count();
        assert_eq!(pauses, 5);
        for pair in asks.windows(2) {
            assert!(pair != ["admit", "admit"], "{asks:?}");
            assert!(pair[1] != "admit" || pair[0] == "pause", "{asks:?}");
        }
        let (asks, shell) = drive_loop(true, b"[ $i -lt 40 ]; i=$((i+1))");
        assert_eq!(shell.vars.scalar("i"), Some(&b"40"[..]));
        assert_eq!(asks.iter().filter(|&&ask| ask == "admit").count(), 41);
    }

    #[test]
    fn a_list_the_host_runs_ends_what_the_walker_held_unwatched() {
        let (asks, shell) = drive_loop(false, b"[ $i -lt 40 ]; f $i");
        assert_eq!(shell.vars.scalar("i"), Some(&b"40"[..]));
        assert_eq!(asks, ["admit", "run", "admit"]);
    }

    /// Drive a `for` over 1 to `count` whose body is `line`, admitting
    /// every command unwatched and answering each landing as `land`
    /// says; each ask's tag, what was landed, and the end.
    fn drive_writes(
        line: &[u8],
        count: usize,
        admitted: impl Fn(usize) -> (Option<bool>, bool),
        land: impl Fn(usize) -> Answer,
    ) -> (Vec<&'static str>, Vec<u8>, Ended<Expanded>) {
        let tree = crate::shell::parse::parse(line);
        let nodes = tree.named_children(0).map(|node| (node, 1)).collect();
        let mut shell = shell();
        shell.vars.seed("kept", Value::Scalar(b"yes".to_vec()));
        let construct = Construct::For {
            variable: "v".to_owned(),
            head: Vec::new(),
            values: (1..=count).map(|n| n.to_string().into_bytes()).collect(),
            body: 0,
        };
        let mut task = control(shell, Arc::new(tree), construct, vec![Some(nodes)]);
        let (mut asks, mut landed) = (Vec::new(), Vec::new());
        while let Some(ask) = task.step() {
            match ask {
                Ask::Admit { shell, .. } => {
                    asks.push("admit");
                    let turn = asks.iter().filter(|&&ask| ask == "admit").count();
                    let (admitted, watched) = admitted(turn);
                    task.answer(Answer::Admitted {
                        shell: Box::new(shell),
                        admitted,
                        watched,
                    });
                }
                Ask::Pause { .. } => {
                    asks.push("pause");
                    task.answer(Answer::Resumed {
                        now_us: 0,
                        waiting: false,
                        hidden: None,
                    });
                }
                Ask::Land { stdout, .. } => {
                    asks.push("land");
                    landed.extend(stdout);
                    task.answer(land(asks.iter().filter(|&&ask| ask == "land").count()));
                }
                _ => panic!("expected an admission, a pause or a landing"),
            }
        }
        (asks, landed, task.output().unwrap())
    }

    /// Drive a `for` over `a`, `b` and 64 `c`s whose body calls `f $v`
    /// under `limit`, the host answering each call it is asked about with
    /// `definition`, which no policy watches; each ask's tag.
    fn drive_calls(limit: Option<usize>, definition: &[u8]) -> Vec<&'static str> {
        let tree = crate::shell::parse::parse(b"f $v");
        let nodes = tree.named_children(0).map(|node| (node, 1)).collect();
        let mut shell = shell();
        shell.functions = Arc::new(vec![b"f".to_vec()]);
        shell.env_limit = limit.map(|limit| shell.vars.held() + limit);
        let construct = Construct::For {
            variable: "v".to_owned(),
            head: Vec::new(),
            values: vec![b"a".to_vec(), b"b".to_vec(), vec![b'c'; 64]],
            body: 0,
        };
        let mut task = control(shell, Arc::new(tree), construct, vec![Some(nodes)]);
        let mut asks = Vec::new();
        while let Some(ask) = task.step() {
            match ask {
                Ask::Call { shell, .. } => {
                    asks.push("call");
                    task.answer(Answer::Called {
                        shell: Box::new(shell),
                        source: Some(Some(definition.to_vec())),
                        watched: false,
                        outside: 100,
                    });
                }
                Ask::Run { shell, .. } => {
                    asks.push("run");
                    let ran = Ran {
                        status: 0,
                        unwound: Unwound::None,
                        exiting: false,
                    };
                    task.answer(Answer::Ran {
                        shell: Box::new(shell),
                        ran,
                    });
                }
                _ => panic!("expected a call or a run"),
            }
        }
        assert!(task.output().unwrap().result.is_ok());
        asks
    }

    #[test]
    fn a_call_runs_unasked_only_while_its_words_fit_max_env() {
        let definition = b"f() { y=1; }";
        assert_eq!(drive_calls(None, definition), ["call"]);
        assert_eq!(drive_calls(Some(240), definition), ["call"]);
        assert_eq!(drive_calls(Some(200), definition), ["call", "run"]);
    }

    #[test]
    fn a_call_is_asked_about_again_once_one_sets_funcnest() {
        assert_eq!(drive_calls(None, b"f() { FUNCNEST=9; }"), ["call"; 3]);
    }

    #[test]
    fn a_pause_the_host_fails_inside_an_expansion_stops_the_loop() {
        for line in [
            &b"r=${v^^a}"[..],
            b"echo ${v^^a}",
            b"case ${v^^a} in x) ;; esac",
            b"if ((1)); then r=${v^^a}; fi",
        ] {
            let shown = String::from_utf8_lossy(line);
            let tree = crate::shell::parse::parse(line);
            let nodes = tree.named_children(0).map(|node| (node, 1)).collect();
            let construct = Construct::For {
                variable: "v".to_owned(),
                head: Vec::new(),
                values: vec![vec![b'a'; 40_000]; 2],
                body: 0,
            };
            let mut task = control(shell(), Arc::new(tree), construct, vec![Some(nodes)]);
            let Some(Ask::Pause { .. }) = task.step() else {
                panic!("expected a pause: {shown}");
            };
            task.answer(Answer::Failed(Fault::Host("cancelled")));
            assert!(task.step().is_none(), "{shown}");
            assert!(task.output().unwrap().result.is_err(), "{shown}");
        }
    }

    #[test]
    fn what_a_loop_writes_lands_before_each_pause_and_at_its_end() {
        let (asks, landed, ended) =
            drive_writes(b"echo $v", 40, |_| (Some(true), false), |_| Answer::Landed);
        let expected: Vec<u8> = (1..=40)
            .flat_map(|n| format!("{n}\n").into_bytes())
            .collect();
        assert_eq!(landed, expected);
        assert_eq!(
            asks,
            [
                "admit", "land", "pause", "admit", "land", "pause", "admit", "land"
            ]
        );
        assert!(ended.result.is_ok());
    }

    #[test]
    fn a_landing_the_host_fails_stops_the_loop_with_its_shell() {
        let (asks, landed, ended) = drive_writes(
            b"echo $v",
            40,
            |_| (Some(true), false),
            |_| Answer::Failed(Fault::Host("the reader left")),
        );
        assert_eq!(asks, ["admit", "land"]);
        assert_eq!(landed.iter().filter(|&&byte| byte == b'\n').count(), 15);
        assert!(ended.result.is_err());
        assert_eq!(ended.shell.vars.scalar("kept"), Some(&b"yes"[..]));
        assert_eq!(ended.shell.vars.scalar("v"), Some(&b"16"[..]));
    }

    #[test]
    fn what_a_loop_wrote_lands_before_its_fault_stops_it() {
        let (asks, landed, ended) = drive_writes(
            b"echo $v",
            5,
            |turn| ((turn < 3).then_some(true), true),
            |_| Answer::Landed,
        );
        assert_eq!(asks, ["admit", "admit", "admit", "land"]);
        assert_eq!(landed, b"1\n2\n");
        assert!(ended.result.is_err());
        assert_eq!(ended.shell.vars.scalar("v"), Some(&b"3"[..]));
    }

    #[test]
    fn a_write_lands_at_once() {
        let mut shell = shell();
        let (result, _) = write(
            &mut shell,
            Write::Arith {
                text: b"y = 6 * 7".to_vec(),
                expand: false,
            },
            true,
        );
        assert_eq!(result.ok(), Some(42));
        assert_eq!(shell.vars.scalar("y"), Some(&b"42"[..]));
    }
}
