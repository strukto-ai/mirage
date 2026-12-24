use std::collections::HashMap;
use std::future::Future;
use std::rc::Rc;
use std::sync::Arc;

use super::builtin::{echo, printf, read_fields, read_text};
use super::declare::{Declaration, Operand, denied, is_name, run_declaration};
use super::shell::{IFS_DEFAULT, Shell};
use super::write::{Fault, Writer};
use super::{Diagnostic, Signal, arith_line, voiced};
use crate::constants::FLUSH;
use crate::shell::parse::Tree;
use crate::workspace::expand::arith;
use crate::workspace::expand::parameter::scan_parameter;
use crate::workspace::expand::pattern::{self, Pattern};
use crate::workspace::expand::{Expander, Field, Host, Substitution};
use crate::workspace::session::{EXPORT, Value};

/// How a list of statements the host ran left.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Unwound {
    #[default]
    None,
    Break(u32),
    Continue(u32),
    /// `return`, `exit` or a failure; the host holds what unwinds.
    Stop,
}

/// What running a list came to.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Ran {
    pub status: i32,
    pub unwound: Unwound,
    /// `set -e` is ending the shell, which stops a loop's next turn.
    pub exiting: bool,
}

/// How an arm of `case` ends.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Fall {
    /// `;;`.
    Stop,
    /// `;&`: the next arm's body runs untested.
    Through,
    /// `;;&`: the arms after it are tested.
    Test,
}

impl std::str::FromStr for Fall {
    type Err = String;

    /// A terminator as the parser spells it.
    fn from_str(terminator: &str) -> Result<Self, String> {
        Ok(match terminator {
            ";;" => Fall::Stop,
            ";&" => Fall::Through,
            ";;&" => Fall::Test,
            other => return Err(format!("no terminator {other}")),
        })
    }
}

/// An arm of `case`: its pattern nodes, its body and how it ends.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Arm {
    pub patterns: Vec<usize>,
    pub body: usize,
    pub fall: Fall,
}

/// One expression of a C-style `for`: its nodes and tokens in order, and
/// the node after them, whose start ends the expression's text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Slot {
    pub parts: Vec<usize>,
    pub closer: Option<usize>,
}

/// A compound command; each `usize` that is no node names a list of
/// statements the host holds.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Construct {
    If {
        branches: Vec<(usize, usize)>,
        otherwise: usize,
    },
    While {
        test: usize,
        body: usize,
        until: bool,
    },
    For {
        variable: String,
        values: Vec<Vec<u8>>,
        /// The first line as `set -x` prints it each turn.
        head: Vec<u8>,
        body: usize,
    },
    CFor {
        slots: [Option<Slot>; 3],
        body: usize,
    },
    Case {
        word: Vec<u8>,
        arms: Vec<Arm>,
    },
    /// A line's statements, run once in order.
    List {
        body: usize,
    },
}

/// What a construct came to: the line that refused it and its status 1
/// when `failed`, and what goes on unwinding past it.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Control {
    pub said: Vec<u8>,
    pub failed: bool,
    pub unwound: Unwound,
    /// What the statements run here last left in `PIPESTATUS`, for the host
    /// to record.
    pub pending: Option<Vec<i32>>,
    /// The construct's status, when a list run here set it last.
    pub status: Option<i32>,
}

impl Control {
    fn left(unwound: Unwound) -> Self {
        Self {
            unwound,
            ..Self::default()
        }
    }

    fn refused(said: Vec<u8>) -> Self {
        Self {
            said,
            failed: true,
            ..Self::default()
        }
    }
}

/// A list the host is asked to run.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ListRun {
    pub list: usize,
    /// The statements to run in place of `list`'s, by node, when the list
    /// is one the construct found inside its own (a `case` arm's), from
    /// the first to run.
    pub nodes: Vec<usize>,
    /// Its status decides a branch, or it runs inside a list whose status
    /// does: `set -e` acts on nothing in it.
    pub test: bool,
    /// What it leaves joins the construct's result whole; of a loop's test
    /// only what it wrote does.
    pub whole: bool,
    /// The first statement to run, those before it having run here.
    pub start: usize,
    /// What the statements run here left, for the host to record: `$?`,
    /// and `PIPESTATUS` when they set it.
    pub pending: Option<(i32, Option<Vec<i32>>)>,
    /// The construct reads the session, so the host frames the shell again.
    pub framed: bool,
    /// What the construct said since the last list, which goes out before
    /// it: its expansions' stderr and the lines of `set -x`.
    pub said: Vec<Diagnostic>,
    /// What a call the list now runs had read off the construct's input,
    /// which goes back to it first.
    pub unread: Vec<u8>,
}

/// The stream a command runs as on its words when it reads nothing but
/// its standard input: the stream's name and configuration, and whether
/// it reads that input through requests (`sed`) rather than being fed it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FilterStream {
    pub kind: String,
    pub config: Vec<u8>,
    pub requests: bool,
}

/// What a construct asks of its host: to run one list on the shell, and
/// whether a test it evaluates itself may run.
pub trait Runs {
    fn run(&mut self, shell: &mut Shell, run: ListRun) -> impl Future<Output = Result<Ran, Fault>>;

    /// Whether the statement `node` may run here as the command `name` on
    /// its expanded `words`: true when the host's gate says nothing of it
    /// and nothing judges it once it ran. False sends the statement to the
    /// host, which runs it as it runs any command.
    fn admit(
        &mut self,
        shell: &mut Shell,
        name: &[u8],
        words: &[Vec<u8>],
        node: Option<usize>,
    ) -> impl Future<Output = Result<bool, Fault>>;

    /// Whether the statement `node` may run here as a call of the
    /// function `name` on its expanded `words`, and the definition it
    /// runs when it may: None sends the statement to the host, as when
    /// the words would pass `max_env`. A call in a substitution has no
    /// node.
    fn call(
        &mut self,
        shell: &mut Shell,
        name: &[u8],
        words: &[Vec<u8>],
        node: Option<usize>,
    ) -> impl Future<Output = Result<Option<Rc<[u8]>>, Fault>>;

    /// The stream the command `name` of the pipeline stage `node` runs as
    /// on its expanded `words`, when it reads nothing but its standard
    /// input and may run here as `admit` says: None sends the statement to
    /// the host. A stage in a substitution has no node.
    fn stream(
        &mut self,
        shell: &mut Shell,
        name: &[u8],
        words: &[Vec<u8>],
        node: Option<usize>,
    ) -> impl Future<Output = Result<Option<Rc<FilterStream>>, Fault>>;

    /// How `stream` comes out over `input`, a pipeline stage's standard
    /// input, run whole (`run_filter`): its status and what it wrote, None
    /// for the host to run the statement.
    fn filter(
        &mut self,
        shell: &mut Shell,
        stream: &FilterStream,
        input: Vec<u8>,
    ) -> impl Future<Output = Result<Option<(i32, Vec<u8>)>, Fault>>;

    /// The next line of the construct's input, read off it, when all of it
    /// has arrived: None for `read` to wait for it on the host.
    fn read(&mut self) -> impl Future<Output = Result<Option<Vec<u8>>, Fault>>;

    /// The host's turn as the lists run here go by: it lets others run and
    /// sets the shell's clock. True when something waits for it to run the
    /// next list itself (a signal's trap).
    fn turn(&mut self, shell: &mut Shell) -> impl Future<Output = Result<bool, Fault>>;

    /// Hold what a statement run here wrote on its stdout, which the host
    /// lands where the construct's output goes before it runs anything
    /// else or lets others run.
    fn write(&mut self, shell: &Shell, bytes: Vec<u8>) -> impl Future<Output = Result<(), Fault>>;

    /// Hide from `shell` what a profile the session took on while the host
    /// let others run hides, before the next statement runs here or the
    /// shell goes to the host.
    fn hide(&mut self, _shell: &mut Shell) {}

    /// Whether a signal's trap waits for the statement that ran last to
    /// end, which a pause in its expansion heard of: once, for the host to
    /// run the action before the next statement.
    fn waiting(&mut self) -> bool {
        false
    }
}

/// A statement that runs inside the loop: it touches no stream, no mount
/// and no state of the host's.
#[derive(Clone, Debug, PartialEq, Eq)]
struct Quick {
    /// Its place in its list.
    at: usize,
    line: usize,
    action: Action,
    /// The command substitutions its words hold, in order, by node, each
    /// with its statements; a `( )` is one of its own.
    substitutions: Rc<[(usize, Rc<[Quick]>)]>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
enum Action {
    Arith(usize),
    Assign(String, Option<usize>),
    /// One of `QUICK_COMMANDS`: the statement, its name and its words.
    Command(usize, Vec<u8>, Vec<usize>),
    /// An `if` or a `case` whose word expands quietly: it runs here, the
    /// host running any of its lists that cannot.
    Construct(usize),
    /// A `( )`, which runs as a command substitution does where one takes
    /// what it writes, or where it writes nothing (`silent`).
    Subshell(usize),
    /// A call of a function the session holds: the statement, its name
    /// and its words.
    Call(usize, Vec<u8>, Vec<usize>),
    /// `local` on names and plain assignments, by node.
    Local(Vec<usize>),
    /// `read`: the value of an `IFS=` before it, None for an empty one,
    /// and its words.
    Read(Option<Option<usize>>, Vec<usize>),
    /// A pipeline of a command of `WRITERS` and commands of `FILTERS`, each
    /// stage its statement, its name and its words.
    Pipeline(Vec<(usize, Vec<u8>, Vec<usize>)>),
}

impl Action {
    /// The nodes it expands.
    fn words(&self, tree: &Tree) -> Vec<usize> {
        match self {
            Action::Arith(node) | Action::Subshell(node) => vec![*node],
            Action::Assign(_, value) => value.iter().copied().collect(),
            Action::Command(_, _, words) | Action::Call(_, _, words) | Action::Local(words) => {
                words.clone()
            }
            Action::Read(ifs, words) => ifs.iter().flatten().chain(words).copied().collect(),
            Action::Pipeline(stages) => stages
                .iter()
                .flat_map(|(_, _, words)| words)
                .copied()
                .collect(),
            Action::Construct(node) if tree.kind(*node) == "case_statement" => {
                tree.named_children(*node).take(1).collect()
            }
            Action::Construct(_) => Vec::new(),
        }
    }
}

/// The variables a call frame sets, which a function body run here reads
/// nowhere.
const FRAMED: [&str; 4] = ["LINENO", "FUNCNAME", "BASH_LINENO", "BASH_SOURCE"];

/// The commands a construct runs itself, its words alone deciding what
/// they do: the tests, and the builtins that write their stdout or
/// nothing; and `return`, in a function's body run here.
const QUICK_COMMANDS: [&[u8]; 8] = [
    b"[", b"test", b":", b"true", b"false", b"echo", b"printf", b"return",
];

/// The commands that may start a pipeline run here: what they write their
/// words alone decide, and they read nothing, so the construct's input
/// stays whole for whatever reads it next.
const WRITERS: [&[u8]; 5] = [b":", b"true", b"false", b"echo", b"printf"];

/// The commands a later pipeline stage run here may be: each a generic
/// whose `filter_stream` names, on both hosts, the stream a line of it runs
/// as when it reads nothing but its standard input. A stage of any other
/// command sends the pipeline to the host without asking it anything; one
/// that reads nothing (`true`) may end before what writes to it, which
/// then dies of SIGPIPE or not as the race goes.
const FILTERS: [&[u8]; 3] = [b"sed", b"tr", b"cut"];

/// The variables whose read draws from a generator or counts on a clock,
/// which a command run here never reads, so it can always hand a
/// statement to the host having changed nothing.
const DRAWN: [&str; 6] = [
    "RANDOM",
    "SRANDOM",
    "SECONDS",
    "EPOCHSECONDS",
    "EPOCHREALTIME",
    "BASHPID",
];

/// The binary operators `test` reads in a three-word test.
const TEST_BINARY: [&[u8]; 14] = [
    b"=", b"==", b"!=", b"<", b">", b"-eq", b"-ne", b"-lt", b"-le", b"-gt", b"-ge", b"-nt", b"-ot",
    b"-ef",
];

/// The operators of `${name op word}` that read and do nothing more: a
/// default or an alternative, a pattern removed or replaced, a case
/// changed. `=` assigns, `?` fails, `:` reads an offset as arithmetic,
/// which may assign, and `@` and `!` read past the name.
const READING_OPS: [&str; 16] = [
    ":-", "-", ":+", "+", "#", "##", "%", "%%", "/", "//", "/#", "/%", "^", "^^", ",", ",,",
];

/// Whether a node expands with nothing happening but reads, its command
/// substitutions aside, which run ahead of it (`Quick::substitutions`).
fn calm(tree: &Tree, node: usize) -> bool {
    match tree.kind(node) {
        "command_substitution" => return true,
        "process_substitution" => return false,
        "expansion" if !reading(tree, node) || substitutes(tree, node) => return false,
        "regex" | "word" if !plain_text(tree.text(node)) => return false,
        _ => {}
    }
    tree.children(node).all(|child| calm(tree, child))
}

/// Whether `${...}` reads a parameter and does nothing more: one node
/// braced, `${#name}`, or a name and one of `READING_OPS`.
fn reading(tree: &Tree, node: usize) -> bool {
    let parameter =
        |child: usize| matches!(tree.kind(child), "variable_name" | "special_variable_name");
    let children: Vec<usize> = tree.children(node).collect();
    match children.as_slice() {
        [_, only, _] => tree.nodes[*only].named,
        [_, hash, name, _] if tree.kind(*hash) == "#" => parameter(*name),
        [_, name, operator, ..] => parameter(*name) && READING_OPS.contains(&tree.kind(*operator)),
        _ => false,
    }
}

/// Whether a command substitution stands in a node.
fn substitutes(tree: &Tree, node: usize) -> bool {
    tree.kind(node) == "command_substitution"
        || tree.children(node).any(|child| substitutes(tree, child))
}

/// Whether text the parser left whole, a pattern or a word inside
/// `${...}`, holds no substitution: no backquote, and every `$` starts a
/// parameter's name.
fn plain_text(text: &[u8]) -> bool {
    !text.contains(&b'`')
        && text
            .iter()
            .enumerate()
            .all(|(at, &byte)| byte != b'$' || scan_parameter(text, at).is_some())
}

/// Whether a word expands with nothing happening but reads, its command
/// substitutions aside, and its arithmetic, which stops it when it would
/// assign (`Shell::attempting`).
fn plain_word(tree: &Tree, node: usize) -> bool {
    let reading = match tree.kind(node) {
        "arithmetic_expansion" | "ansi_c_string" | "command_substitution" => true,
        "word" | "number" | "raw_string" | "string" | "simple_expansion" | "expansion"
        | "concatenation" => tree
            .named_children(node)
            .all(|child| plain_word(tree, child)),
        "string_content" | "variable_name" | "special_variable_name" | "regex" => true,
        _ => false,
    };
    reading && calm(tree, node)
}

/// The name and the value of an assignment that stores a plain scalar:
/// `name=value`, its value one of the words that expand quietly.
fn plain_assignment(tree: &Tree, node: usize) -> Option<(&str, Option<usize>)> {
    let children: Vec<usize> = tree.children(node).collect();
    let [name, operator, rest @ ..] = children.as_slice() else {
        return None;
    };
    let spelled = std::str::from_utf8(tree.text(*name)).ok()?;
    let value = rest.first().copied();
    let plain = tree.kind(*name) == "variable_name"
        && tree.kind(*operator) == "="
        && rest.len() < 2
        && spelled != "OPTIND"
        && spelled != "PIPESTATUS"
        && value.is_none_or(|value| plain_word(tree, value));
    plain.then_some((spelled, value))
}

/// The value an `IFS=` before a command gives it, None for an empty one;
/// None outright for any other assignment.
fn ifs_value(tree: &Tree, node: usize) -> Option<Option<usize>> {
    let children: Vec<usize> = tree.children(node).collect();
    let [name, operator, rest @ ..] = children.as_slice() else {
        return None;
    };
    let value = rest.first().copied();
    let plain = tree.text(*name) == b"IFS"
        && tree.kind(*operator) == "="
        && rest.len() < 2
        && value.is_none_or(|value| plain_word(tree, value));
    plain.then_some(value)
}

/// The command substitutions in a node, or the `( )` it is, each with its
/// statements, added to `found`: None when a statement of one cannot run
/// here.
fn substitutions(
    tree: &Tree,
    node: usize,
    line: usize,
    functions: &[Vec<u8>],
    found: &mut Vec<(usize, Rc<[Quick]>)>,
) -> Option<()> {
    if !matches!(tree.kind(node), "command_substitution" | "subshell") {
        return tree
            .named_children(node)
            .try_for_each(|child| substitutions(tree, child, line, functions, found));
    }
    // A backtick's text is read anew when it runs.
    if !matches!(tree.kind(tree.children(node).next()?), "$(" | "(") {
        return None;
    }
    let statements: Vec<(usize, usize)> =
        tree.named_children(node).map(|node| (node, line)).collect();
    found.push((node, quick_list(tree, &statements, true, functions)?));
    Some(())
}

/// Whether statements write nothing. A `( )` that writes to a pipe whose
/// reader left ends alone, where the construct's own write would end the
/// shell, so the host runs one that may.
fn silent(statements: &[Quick]) -> bool {
    statements.iter().all(|statement| match &statement.action {
        Action::Arith(_) | Action::Assign(..) | Action::Read(..) | Action::Local(_) => true,
        Action::Command(_, name, _) => name != b"echo" && name != b"printf",
        Action::Subshell(_) => statement.substitutions.iter().all(|(_, held)| silent(held)),
        Action::Construct(_) | Action::Call(..) | Action::Pipeline(_) => false,
    })
}

/// A pipeline stage's name and words, when it is a command with neither
/// an assignment nor a redirection before it and its words expand
/// quietly.
fn stage(tree: &Tree, node: usize) -> Option<(Vec<u8>, Vec<usize>)> {
    if tree.kind(node) != "command" {
        return None;
    }
    let children: Vec<usize> = tree.children(node).collect();
    let (head, words) = children.split_first()?;
    if tree.kind(*head) != "command_name" {
        return None;
    }
    let named: Vec<usize> = tree.named_children(*head).collect();
    let [spelled] = named.as_slice() else {
        return None;
    };
    (tree.kind(*spelled) == "word" && words.iter().all(|&word| plain_word(tree, word)))
        .then(|| (tree.text(*spelled).to_vec(), words.to_vec()))
}

fn quick_action(tree: &Tree, node: usize, functions: &[Vec<u8>]) -> Option<Action> {
    let parent = tree.nodes[node].parent;
    let backgrounded = parent != u32::MAX
        && tree.children(parent as usize).contains(&(node + 1))
        && tree.kind(node + 1) == "&";
    if backgrounded {
        return None;
    }
    let children: Vec<usize> = tree.children(node).collect();
    match tree.kind(node) {
        "compound_statement" if tree.kind(*children.first()?) == "((" && calm(tree, node) => {
            Some(Action::Arith(node))
        }
        "variable_assignment" => {
            plain_assignment(tree, node).map(|(name, value)| Action::Assign(name.to_owned(), value))
        }
        "declaration_command" => {
            let (keyword, operands) = children.split_first()?;
            let plain = |&operand: &usize| match tree.kind(operand) {
                "variable_name" => true,
                "variable_assignment" => plain_assignment(tree, operand).is_some(),
                _ => false,
            };
            (tree.kind(*keyword) == "local" && !operands.is_empty() && operands.iter().all(plain))
                .then(|| Action::Local(operands.to_vec()))
        }
        "command" => {
            let (ifs, children) = match children.split_first()? {
                (first, rest) if tree.kind(*first) == "variable_assignment" => {
                    (Some(ifs_value(tree, *first)?), rest)
                }
                _ => (None, children.as_slice()),
            };
            let (head, words) = children.split_first()?;
            if tree.kind(*head) != "command_name" {
                return None;
            }
            let named: Vec<usize> = tree.named_children(*head).collect();
            let [spelled] = named.as_slice() else {
                return None;
            };
            let name = tree.text(*spelled);
            if tree.kind(*spelled) != "word" || !words.iter().all(|&word| plain_word(tree, word)) {
                return None;
            }
            if name == b"read" {
                return Some(Action::Read(ifs, words.to_vec()));
            }
            if ifs.is_some() {
                return None;
            }
            if QUICK_COMMANDS.contains(&name) {
                return Some(Action::Command(node, name.to_vec(), words.to_vec()));
            }
            functions
                .iter()
                .any(|function| function == name)
                .then(|| Action::Call(node, name.to_vec(), words.to_vec()))
        }
        "if_statement" => Some(Action::Construct(node)),
        "subshell" => Some(Action::Subshell(node)),
        "pipeline" => {
            let mut stages = Vec::new();
            for &child in children.iter().filter(|&&child| tree.kind(child) != "|") {
                let (name, words) = stage(tree, child)?;
                stages.push((child, name, words));
            }
            // A later stage expands from the `$?` the pipeline found, so a
            // substitution in it, which sets its own, goes to the host.
            let later = |(_, name, words): &(usize, Vec<u8>, Vec<usize>)| {
                FILTERS.contains(&name.as_slice())
                    && !functions.contains(name)
                    && !words.iter().any(|&word| substitutes(tree, word))
            };
            let first = stages.first()?;
            (stages.len() > 1
                && WRITERS.contains(&first.1.as_slice())
                && stages[1..].iter().all(later))
            .then_some(Action::Pipeline(stages))
        }
        "case_statement" => {
            let word = tree.named_children(node).next()?;
            plain_word(tree, word).then_some(Action::Construct(node))
        }
        _ => None,
    }
}

/// The variables a command's words read, as typed, those in text the
/// parser left whole included.
fn read_names(tree: &Tree, node: usize, names: &mut Vec<String>) {
    match tree.kind(node) {
        "variable_name" => names.push(String::from_utf8_lossy(tree.text(node)).into_owned()),
        "regex" | "word" => {
            let text = tree.text(node);
            for at in 0..text.len() {
                if let Some((name, _)) = scan_parameter(text, at) {
                    names.push(String::from_utf8_lossy(name).into_owned());
                }
            }
        }
        _ => {}
    }
    for child in tree.named_children(node) {
        read_names(tree, child, names);
    }
}

/// A test operand as `test` reads an integer, where nothing but a sign
/// and digits spell it; None for any other spelling or a value past 64
/// bits, which the host reads and refuses with test's own diagnostic.
fn test_integer(text: &[u8]) -> Option<i64> {
    let (negative, digits) = match text {
        [b'-', rest @ ..] => (true, rest),
        [b'+', rest @ ..] => (false, rest),
        _ => (false, text),
    };
    if digits.is_empty() || !digits.iter().all(u8::is_ascii_digit) {
        return None;
    }
    let first = digits.iter().position(|&digit| digit != b'0');
    let digits = first.map_or(&b"0"[..], |at| &digits[at..]);
    if digits.len() > 19 {
        return None;
    }
    let magnitude: i128 = std::str::from_utf8(digits).ok()?.parse().ok()?;
    i64::try_from(if negative { -magnitude } else { magnitude }).ok()
}

/// `test`'s two-word rule where the answer needs nothing but the words:
/// `!` and the string operators.
fn test_two(first: &[u8], second: &[u8]) -> Option<bool> {
    match first {
        b"!" | b"-z" => Some(second.is_empty()),
        b"-n" => Some(!second.is_empty()),
        _ => None,
    }
}

/// `test`'s three-word rule, by its order: `-a` and `-o` join two
/// strings, then a binary operator, then `!` before two words, then
/// parentheses round one.
fn test_three(first: &[u8], middle: &[u8], last: &[u8]) -> Option<bool> {
    let (one, two) = (!first.is_empty(), !last.is_empty());
    let integers = || Some((test_integer(first)?, test_integer(last)?));
    match middle {
        b"-a" => Some(one && two),
        b"-o" => Some(one || two),
        b"=" | b"==" => Some(first == last),
        b"!=" => Some(first != last),
        b"-eq" => integers().map(|(a, b)| a == b),
        b"-ne" => integers().map(|(a, b)| a != b),
        b"-lt" => integers().map(|(a, b)| a < b),
        b"-le" => integers().map(|(a, b)| a <= b),
        b"-gt" => integers().map(|(a, b)| a > b),
        b"-ge" => integers().map(|(a, b)| a >= b),
        _ if TEST_BINARY.contains(&middle) => None,
        _ if first == b"!" => test_two(middle, last).map(|held| !held),
        _ if first == b"(" && last == b")" => Some(!middle.is_empty()),
        _ => None,
    }
}

/// What `test` answers on `words`, its brackets off, where the answer
/// needs nothing but them: strings, integers, `!`, `-a`, `-o` and
/// parentheses, up to four words by test's arity rules. None for a file
/// operator, a word test refuses, or a longer test, which the host
/// evaluates.
fn quick_test(words: &[&[u8]]) -> Option<bool> {
    match *words {
        [] => Some(false),
        [only] => Some(!only.is_empty()),
        [first, second] => test_two(first, second),
        [first, middle, last] => test_three(first, middle, last),
        [b"!", first, middle, last] => test_three(first, middle, last).map(|held| !held),
        [b"(", first, second, b")"] => test_two(first, second),
        _ => None,
    }
}

/// What a command of `QUICK_COMMANDS` comes to on its expanded words, its
/// status and what it writes, when they alone decide it: `test` on
/// strings and integers, `echo` but for escapes, and `printf` on a plain
/// format and ASCII words, no option, within what goes to the host at once.
fn answer(name: &[u8], texts: &[Vec<u8>]) -> Option<(i32, Vec<u8>)> {
    match name {
        b":" | b"true" => Some((0, Vec::new())),
        b"false" => Some((1, Vec::new())),
        b"echo" => Some((0, echo(texts)?)),
        b"printf" => {
            if texts.first()?.first() == Some(&b'-') || !texts.iter().all(|text| text.is_ascii()) {
                return None;
            }
            Some((0, printf(texts, FLUSH)?))
        }
        _ => {
            let mut tested: Vec<&[u8]> = texts.iter().map(Vec::as_slice).collect();
            if name == b"[" && tested.pop()? != b"]" {
                return None;
            }
            Some((i32::from(!quick_test(&tested)?), Vec::new()))
        }
    }
}

/// A list's statements when all of them can run inside the loop. Those
/// of a list `found` inside a statement are numbered by that statement's
/// line, so one reading `LINENO` runs on the host, which numbers it.
fn quick_list(
    tree: &Tree,
    nodes: &[(usize, usize)],
    found: bool,
    functions: &[Vec<u8>],
) -> Option<Rc<[Quick]>> {
    let statements = nodes
        .iter()
        .enumerate()
        .filter(|&(_, &(node, _))| tree.kind(node) != "comment")
        .map(|(at, &(node, line))| {
            if found {
                let mut names = Vec::new();
                read_names(tree, node, &mut names);
                if names.iter().any(|name| name == "LINENO") {
                    return None;
                }
            }
            let action = quick_action(tree, node, functions)?;
            let mut found = Vec::new();
            for word in action.words(tree) {
                substitutions(tree, word, line, functions, &mut found)?;
            }
            Some(Quick {
                at,
                line,
                action,
                substitutions: found.into(),
            })
        })
        .collect::<Option<Vec<_>>>()?;
    (!statements.is_empty()).then(|| Rc::from(statements))
}

/// The options that watch every statement, or let one refuse once its
/// words expanded, so the host runs it.
const WATCHING: [&str; 5] = ["xtrace", "verbose", "errexit", "nounset", "noexec"];

/// Whether the host watches every statement: a `WATCHING` option is on, as
/// `option` reads it, or an ERR action is set.
fn watched(option: impl Fn(&str) -> bool, err_trap: bool) -> bool {
    err_trap || WATCHING.iter().any(|&name| option(name))
}

/// Whether a construct runs every one of a line's statements itself under
/// the options `option` reads and with an ERR action set or not,
/// `functions` the session's, each its name and its definition: none is
/// one it hands back wherever it stands at the top of a line (`alone`).
pub fn quick(
    tree: &Tree,
    nodes: &[usize],
    functions: &[(Vec<u8>, Vec<u8>)],
    option: impl Fn(&str) -> bool,
    err_trap: bool,
) -> bool {
    if watched(option, err_trap) {
        return false;
    }
    let names: Vec<Vec<u8>> = functions.iter().map(|(name, _)| name.clone()).collect();
    let nodes: Vec<(usize, usize)> = nodes.iter().map(|&node| (node, 0)).collect();
    quick_list(tree, &nodes, false, &names).is_some_and(|statements| {
        statements
            .iter()
            .all(|statement| alone(tree, statement, functions))
    })
}

/// Whether a statement at the top of a line may run here, the host running
/// nothing inside it: not an `if` or a `case`, whose lists the host may run
/// and leave by `exit` or `return`, `return`, which runs only in a
/// function's body, a `( )`, which the host forks as a process of its own,
/// a call of a function whose body cannot run here, or a command whose
/// words, all literal, it cannot answer.
fn alone(tree: &Tree, statement: &Quick, functions: &[(Vec<u8>, Vec<u8>)]) -> bool {
    match &statement.action {
        Action::Construct(_) => false,
        Action::Command(_, name, _) if name == b"return" => false,
        Action::Command(_, name, words) => words
            .iter()
            .map(|&word| literal(tree, word))
            .collect::<Option<Vec<_>>>()
            .is_none_or(|texts| answer(name, &texts).is_some()),
        Action::Subshell(_) => false,
        Action::Call(_, name, _) => functions
            .iter()
            .find(|(held, _)| held == name)
            .is_some_and(|(_, source)| function_body(source, 0).is_some()),
        _ => true,
    }
}

/// What a word expands to when it reads nothing and matches no file: a
/// quoted literal, or a bare word of plain characters.
fn literal(tree: &Tree, node: usize) -> Option<Vec<u8>> {
    let text = tree.text(node);
    match tree.kind(node) {
        "raw_string" => Some(text.get(1..text.len().checked_sub(1)?)?.to_vec()),
        "word" | "number"
            if text
                .iter()
                .all(|byte| byte.is_ascii_alphanumeric() || b"%-_.,:/=+@".contains(byte)) =>
        {
            Some(text.to_vec())
        }
        _ => None,
    }
}

/// A function's body as a walk runs it: its tree and its statements.
type Body = (Tree, Rc<[Quick]>);

/// A function definition: its source, and its body when that can run here.
type Definition = (Rc<[u8]>, Option<Rc<Body>>);

/// The body a function definition holds, as the statements of a walk on
/// `line`: None unless it is a brace group whose statements all run here,
/// none of them a call, and none reads what a call frame sets.
fn function_body(source: &[u8], line: usize) -> Option<Body> {
    let tree = crate::shell::parse::parse(source);
    let definitions: Vec<usize> = tree
        .named_children(0)
        .filter(|&node| tree.kind(node) != "comment")
        .collect();
    let &[definition] = definitions.as_slice() else {
        return None;
    };
    if tree.kind(definition) != "function_definition"
        || tree.field(definition, "redirect").is_some()
    {
        return None;
    }
    let body = tree.field(definition, "body")?;
    if tree.kind(body) != "compound_statement" {
        return None;
    }
    let nodes: Vec<(usize, usize)> = tree.named_children(body).map(|node| (node, line)).collect();
    let mut names = Vec::new();
    for &(node, _) in &nodes {
        read_names(&tree, node, &mut names);
    }
    if names.iter().any(|name| FRAMED.contains(&name.as_str())) {
        return None;
    }
    let quick = quick_list(&tree, &nodes, true, &[])?;
    Some((tree, quick))
}

/// An `if`'s or an `elif`'s statements split at its `then`: the test's,
/// then the rest.
fn test_and_body(tree: &Tree, node: usize) -> (Vec<usize>, Vec<usize>) {
    let cut = tree
        .children(node)
        .find(|&child| tree.kind(child) == "then")
        .map_or(tree.nodes[node].end, |then| tree.nodes[then].start);
    tree.named_children(node)
        .partition(|&child| tree.nodes[child].start < cut)
}

/// A statement that ran here and unwinds nothing.
fn finished(status: i32) -> Ran {
    Ran {
        status,
        unwound: Unwound::None,
        exiting: false,
    }
}

/// Where a loop goes after a list: on, out, or up past the loop.
enum Turn {
    On,
    Leave,
    Up(Unwound),
}

fn turn(ran: &Ran) -> Turn {
    match ran.unwound {
        Unwound::None if ran.exiting => Turn::Leave,
        Unwound::None | Unwound::Continue(1) => Turn::On,
        Unwound::Break(1) => Turn::Leave,
        Unwound::Break(levels) => Turn::Up(Unwound::Break(levels - 1)),
        Unwound::Continue(levels) => Turn::Up(Unwound::Continue(levels - 1)),
        Unwound::Stop => Turn::Up(Unwound::Stop),
    }
}

struct Walk<'a, H> {
    shell: &'a mut Shell,
    host: &'a mut H,
    tree: &'a Tree,
    diagnostics: &'a mut Vec<Diagnostic>,
    /// Each list's statements and their lines: the host's lists, then
    /// those of the compound commands found in them, which the host runs
    /// by their nodes.
    statements: Vec<Option<Vec<(usize, usize)>>>,
    /// How many of `statements` are the host's lists.
    held: usize,
    quick: Vec<Option<Rc<[Quick]>>>,
    /// The compound commands found in the lists, by node, each built once.
    found: HashMap<usize, Rc<Construct>>,
    /// The definition a call of each function last ran, by the function's
    /// name: its source and its body's tree and statements, None when the
    /// body cannot run here.
    bodies: HashMap<Vec<u8>, Definition>,
    /// Whether this walk runs a function's body, or a command substitution
    /// in one, which `return` ends and which calls no function.
    body: bool,
    /// Whether the list running is a test or runs inside one, and whether
    /// what it leaves joins the construct's result whole (`ListRun`).
    test: bool,
    whole: bool,
    /// What the statements of the command substitution or the function this
    /// walk runs wrote, None once one of them has to run on the host, which
    /// then runs all of it, and for a walk of the construct's own lists.
    captured: Option<Vec<u8>>,
    /// What the function this walk runs read off the construct's input, for
    /// the host to read again when it runs the call; None for a command
    /// substitution, which reads nothing.
    read: Option<Vec<u8>>,
    /// The command substitutions the statement running holds, run ahead of
    /// its expansion, by node.
    ran: Vec<(usize, Substitution)>,
    /// Whether the statement running came from a list found in another,
    /// from a function's body or from a substitution, whose line and frame
    /// only the host knows.
    inner: bool,
    framed: bool,
    pending: Option<(i32, Option<Vec<i32>>)>,
    /// Each stage's status in the pipeline the statement running ran here.
    piped: Option<Vec<i32>>,
    status: Option<i32>,
}

impl<H: Host + Runs> Walk<'_, H> {
    fn noexec(&self) -> bool {
        self.shell.option("noexec")
    }

    /// A line of `set -x`, said in its place among the rest.
    fn trace(&mut self, line: &[u8]) {
        if self.shell.option("xtrace") {
            self.diagnostics
                .push(Diagnostic::Bytes([b"+ ", line, b"\n"].concat()));
        }
    }

    /// Whether a statement may run inside the loop: nothing watches it, and
    /// nothing it does can refuse once its expansion went through. What runs
    /// in a substitution or a function changes none of that.
    fn plain(&self) -> bool {
        self.captured.is_some() || !watched(|name| self.shell.option(name), self.shell.err_trap)
    }

    /// Run a statement here. None leaves the shell as it was, for the host
    /// to run it and report what it finds; a fault stops the construct.
    async fn quick(&mut self, statement: &Quick) -> Result<Option<Ran>, Fault> {
        self.host.hide(self.shell);
        self.shell.vars.set_line(statement.line);
        self.shell.vars.set_frame_read(false);
        let status = self.shell.status;
        // What a substitution or a function drew goes with the rest of it.
        let generator = self.captured.is_none().then(|| self.shell.vars.generator());
        let writes = self.captured.is_none()
            && matches!(statement.action, Action::Subshell(_))
            && !silent(std::slice::from_ref(statement));
        let ran = if !writes && self.substitute(&statement.substitutions).await? {
            self.act(statement).await?
        } else {
            None
        };
        if ran.is_none() {
            self.shell.status = status;
            if let Some(generator) = generator {
                self.shell.vars.set_generator(generator);
            }
        }
        Ok(ran)
    }

    /// Run a statement whose command substitutions ran.
    async fn act(&mut self, statement: &Quick) -> Result<Option<Ran>, Fault> {
        let said = self.diagnostics.len();
        let status = match &statement.action {
            Action::Construct(node) => {
                return Box::pin(self.nested(*node, statement.line)).await;
            }
            Action::Call(node, name, words) => {
                self.called(*node, name, words, statement.line).await?
            }
            Action::Command(node, name, words) => {
                let status = self.command(*node, name, words).await?;
                if name == b"return" {
                    return Ok(status.map(|status| Ran {
                        status,
                        unwound: Unwound::Stop,
                        exiting: false,
                    }));
                }
                status
            }
            Action::Local(operands) => self.local(operands).await?,
            Action::Read(ifs, words) => self.read(*ifs, words).await?,
            Action::Subshell(_) => self.subshell(),
            Action::Pipeline(stages) => self.pipeline(stages).await?,
            action => return Ok(self.write(action).await.map(finished)),
        };
        if status.is_none() {
            self.diagnostics.truncate(said);
        }
        Ok(status.map(finished))
    }

    /// Run command substitutions here, each in a child shell of its own,
    /// for the expansion of the statement that holds them: false, having
    /// changed nothing, when the host has to run one. The statement's status
    /// and `$?` read what the last left.
    async fn substitute(&mut self, substitutions: &[(usize, Rc<[Quick]>)]) -> Result<bool, Fault> {
        self.ran.clear();
        let mut status = self.shell.status;
        let tree = self.tree;
        for (node, statements) in substitutions {
            let mut child = self.shell.subshell();
            child.status = status;
            let body = self.body;
            let ran = self.apart(Some(&mut child), tree, statements, body).await;
            // What a profile taken on while the child ran hides is hidden
            // here too, before this shell reads anything more: what the
            // child took on, then what it left waiting.
            self.shell.vars.hide_as(&child.vars);
            self.host.hide(self.shell);
            let Some((ended, stdout)) = ran? else {
                return Ok(false);
            };
            status = ended;
            let ran = Substitution {
                stdout,
                stderr: Vec::new(),
                status,
            };
            self.ran.push((*node, ran));
        }
        Ok(true)
    }

    /// Run statements here with their output held: a command
    /// substitution's on its `child` shell, or a function's, `body` inside
    /// a function. Their status and what they wrote, None when one has to
    /// run on the host, which then runs all of them; one that failed fails
    /// again there.
    async fn apart(
        &mut self,
        child: Option<&mut Shell>,
        tree: &Tree,
        statements: &Rc<[Quick]>,
        body: bool,
    ) -> Result<Option<(i32, Vec<u8>)>, Fault> {
        let mut said = Vec::new();
        let read = if child.is_none() {
            self.read.take()
        } else {
            None
        };
        let mut walk = Walk {
            shell: child.unwrap_or(&mut *self.shell),
            host: &mut *self.host,
            tree,
            diagnostics: &mut said,
            statements: vec![None],
            held: 1,
            quick: vec![Some(Rc::clone(statements))],
            found: HashMap::new(),
            bodies: std::mem::take(&mut self.bodies),
            body,
            test: false,
            whole: true,
            captured: Some(Vec::new()),
            read,
            ran: Vec::new(),
            inner: true,
            framed: false,
            pending: None,
            piped: None,
            status: None,
        };
        let ended = Box::pin(walk.list(0)).await;
        self.bodies = std::mem::take(&mut walk.bodies);
        self.read = walk.read.take().or_else(|| self.read.take());
        let Some(stdout) = walk.captured else {
            return Ok(None);
        };
        match ended {
            Ok(ended) if said.is_empty() => Ok(Some((ended.status, stdout))),
            Err(fault @ Fault::Host(_)) => Err(fault),
            _ => Ok(None),
        }
    }

    /// Keep for the host what the substitutions of the statement running
    /// left in `$?`, which what it runs next reads.
    fn left(&mut self) {
        if let Some((_, ran)) = self.ran.last() {
            let piped = self.pending.take().and_then(|(_, piped)| piped);
            self.pending = Some((ran.status, piped));
        }
    }

    /// Run here the `if` or `case` a list holds at `node`, its statement's
    /// line `line`, the host running any of its lists that cannot run
    /// here. None, having run nothing, when the word a `case` matches
    /// failed to expand here, for the host to run the statement.
    async fn nested(&mut self, node: usize, line: usize) -> Result<Option<Ran>, Fault> {
        let construct = match self.found.get(&node) {
            Some(construct) => Rc::clone(construct),
            None => {
                let construct = Rc::new(self.build(node, line));
                self.found.insert(node, Rc::clone(&construct));
                construct
            }
        };
        match &*construct {
            Construct::If {
                branches,
                otherwise,
            } => self.conditional(branches, *otherwise).await.map(Some),
            Construct::Case { arms, .. } => {
                let tree = self.tree;
                let Some(word) = tree.named_children(node).next() else {
                    return Ok(None);
                };
                // A substitution the host may run again runs nothing on it.
                let runs = |&node: &usize| !calm(tree, node) || substitutes(tree, node);
                if self.draws(&[word])
                    || self.captured.is_some()
                        && arms.iter().flat_map(|arm| &arm.patterns).any(runs)
                {
                    return Ok(None);
                }
                let said = self.diagnostics.len();
                self.shell.attempting = true;
                let word = self.expander().word_text(word).await;
                self.shell.attempting = false;
                let Some(word) = word.ok().filter(|_| !self.framed_read()) else {
                    self.diagnostics.truncate(said);
                    return Ok(None);
                };
                self.left();
                self.case(word, arms).await.map(Some)
            }
            _ => Ok(None),
        }
    }

    /// Run here the call of the function `name` a list holds at `node`, on
    /// its `words`, its statement on `line`. The host has the say on it and
    /// hands over the definition, whose body runs with the call's words for
    /// its positional parameters and a scope for its locals. `$_` then
    /// holds the call's last word, as after any command. None when some of
    /// the body cannot run here, what it wrote undone, for the host to run
    /// the statement.
    async fn called(
        &mut self,
        node: usize,
        name: &[u8],
        words: &[usize],
        line: usize,
    ) -> Result<Option<i32>, Fault> {
        let Some(texts) = self.expanded(words).await else {
            return Ok(None);
        };
        let named = self.captured.is_none().then_some(node);
        let Some(source) = self.host.call(self.shell, name, &texts, named).await? else {
            return Ok(None);
        };
        let body = match self.bodies.get(name) {
            Some((held, body)) if Rc::ptr_eq(held, &source) || *held == source => body.clone(),
            _ => {
                let body = function_body(&source, line).map(Rc::new);
                self.bodies.insert(name.to_vec(), (source, body.clone()));
                body
            }
        };
        let Some(body) = body else {
            return Ok(None);
        };
        let last = texts.last().map_or_else(|| name.to_vec(), Vec::clone);
        let before = self.shell.vars.attempt();
        Arc::make_mut(&mut self.shell.calls).push(texts);
        let outer = self.shell.vars.enter();
        let (tree, statements) = &*body;
        let ran = self.apart(None, tree, statements, true).await;
        Arc::make_mut(&mut self.shell.calls).pop();
        let ran = ran.map(|ran| ran.filter(|(_, wrote)| self.takes_output(wrote)));
        let Ok(Some((status, wrote))) = ran else {
            self.shell.vars.undo(before);
            return ran.map(|_| None);
        };
        self.shell.vars.keep();
        self.read.iter_mut().for_each(Vec::clear);
        self.shell.vars.leave(outer);
        self.shell.vars.seed("_", Value::Scalar(last));
        self.output(wrote).await?;
        Ok(Some(status))
    }

    /// The construct an `if` or `case` statement at `node` holds, its
    /// lists added to the walk's with their statements on `line`.
    fn build(&mut self, node: usize, line: usize) -> Construct {
        let tree = self.tree;
        let functions = if self.body {
            Arc::default()
        } else {
            Arc::clone(&self.shell.functions)
        };
        let mut add = |nodes: Vec<usize>| {
            let statements: Vec<(usize, usize)> =
                nodes.into_iter().map(|node| (node, line)).collect();
            self.quick
                .push(quick_list(tree, &statements, true, &functions));
            self.statements.push(Some(statements));
            self.statements.len() - 1
        };
        if tree.kind(node) == "if_statement" {
            let (test, rest) = test_and_body(tree, node);
            let mut branches = vec![(test, Vec::new())];
            let mut otherwise = Vec::new();
            for child in rest {
                match tree.kind(child) {
                    "elif_clause" => branches.push(test_and_body(tree, child)),
                    "else_clause" => otherwise = tree.named_children(child).collect(),
                    _ => branches.last_mut().map_or((), |(_, body)| body.push(child)),
                }
            }
            let branches = branches
                .into_iter()
                .map(|(test, body)| (add(test), add(body)))
                .collect();
            return Construct::If {
                branches,
                otherwise: add(otherwise),
            };
        }
        let mut arms = Vec::new();
        for item in tree.named_children(node) {
            if tree.kind(item) != "case_item" {
                continue;
            }
            let (mut patterns, mut body, mut fall) = (Vec::new(), Vec::new(), Fall::Stop);
            let mut opened = false;
            for child in tree.children(item) {
                match tree.kind(child) {
                    ")" => opened = true,
                    terminator @ (";;" | ";&" | ";;&") => {
                        fall = terminator.parse().unwrap_or(Fall::Stop);
                    }
                    _ if !tree.nodes[child].named => {}
                    _ if opened => body.push(child),
                    _ => patterns.push(child),
                }
            }
            arms.push(Arm {
                patterns,
                body: add(body),
                fall,
            });
        }
        Construct::Case {
            word: Vec::new(),
            arms,
        }
    }

    /// Run an arithmetic command or an assignment here, None for the host
    /// to run it.
    async fn write(&mut self, action: &Action) -> Option<i32> {
        let expanded = match action {
            Action::Arith(node) => {
                self.shell.attempting = true;
                let expanded = self.expander().arith(*node).await;
                self.shell.attempting = false;
                expanded.ok().filter(|_| !self.framed_read())?
            }
            Action::Assign(_, Some(node)) => self.attempted(*node).await?,
            _ => Vec::new(),
        };
        let inner = self.inner;
        let substituted = self.ran.last().map_or(0, |(_, ran)| ran.status);
        let mut writer = Writer::of(self.shell, Some(&mut *self.diagnostics));
        match action {
            Action::Arith(_) => Some(i32::from(writer.clean_arith(&expanded, inner)? == 0)),
            Action::Assign(name, _) => {
                writer.clean_scalar(name, &expanded)?;
                self.shell.vars.seed("_", Value::Scalar(Vec::new()));
                Some(substituted)
            }
            _ => None,
        }
    }

    /// Run a command of `QUICK_COMMANDS` here: its words read nothing a
    /// read changes and expand to no pattern, and it answers them by them
    /// alone, before the host lets it run as the command it is. What it
    /// writes goes out after what the construct wrote before and before
    /// what it said since, so a command that would write once something
    /// was said goes to the host. `$_` becomes its last word, as after any
    /// command. None changes nothing, for the host to run it; a host that
    /// failed to say stops the construct.
    async fn command(
        &mut self,
        node: usize,
        name: &[u8],
        words: &[usize],
    ) -> Result<Option<i32>, Fault> {
        let Some(texts) = self.expanded(words).await else {
            return Ok(None);
        };
        let answered = if name == b"return" {
            self.returned(&texts).map(|status| (status, Vec::new()))
        } else {
            answer(name, &texts)
        };
        let Some((status, wrote)) = answered else {
            return Ok(None);
        };
        if !self.takes_output(&wrote) {
            return Ok(None);
        }
        let named = self.captured.is_none().then_some(node);
        if !self.host.admit(self.shell, name, &texts, named).await? {
            return Ok(None);
        }
        let last = texts.last().map_or_else(|| name.to_vec(), Vec::clone);
        self.shell.vars.seed("_", Value::Scalar(last));
        self.output(wrote).await?;
        Ok(Some(status))
    }

    /// Run a pipeline here, each stage reading what the one before wrote:
    /// its first, a command of `WRITERS`, answers its words alone, as a
    /// statement of its own does, and each after runs as the stream the
    /// host names for it on its words. Each stage runs in a shell of its
    /// own, as bash forks one: its words start from the `$?` the pipeline
    /// found, the first's substitutions, which run ahead of the statement,
    /// setting its own, and none changes `$_` but the last under `lastpipe`
    /// without `monitor`, which runs in this one. `PIPESTATUS` takes each
    /// one's status, and `$?` the last's, or under `pipefail` the last that
    /// failed. None changes nothing, for the host to run it.
    async fn pipeline(
        &mut self,
        stages: &[(usize, Vec<u8>, Vec<usize>)],
    ) -> Result<Option<i32>, Fault> {
        let found = self.shell.status;
        // A stage's own shell draws from a generator of its own, so a word
        // that reaches `RANDOM` by another name goes to the host.
        let drawn = |shell: &Shell| {
            let (state, last, ..) = shell.vars.generator();
            (state, last)
        };
        let generator = drawn(self.shell);
        let mut statuses = Vec::with_capacity(stages.len());
        let mut piped = Vec::new();
        let mut last = Vec::new();
        for (at, (node, name, words)) in stages.iter().enumerate() {
            self.shell.status = found;
            let texts = self.expanded(words).await;
            let Some(texts) = texts.filter(|_| drawn(self.shell) == generator) else {
                return Ok(None);
            };
            let named = self.captured.is_none().then_some(*node);
            let ran = if at == 0 {
                let answered = answer(name, &texts);
                if answered.is_none() || !self.host.admit(self.shell, name, &texts, named).await? {
                    return Ok(None);
                }
                answered
            } else {
                // A stage takes no more than a statement run here holds.
                let stream = match piped.len() <= FLUSH {
                    true => self.host.stream(self.shell, name, &texts, named).await?,
                    false => None,
                };
                match stream {
                    Some(stream) => {
                        let input = std::mem::take(&mut piped);
                        self.host.filter(self.shell, &stream, input).await?
                    }
                    None => None,
                }
            };
            let Some((status, wrote)) = ran else {
                return Ok(None);
            };
            statuses.push(status);
            piped = wrote;
            last = texts.last().map_or_else(|| name.clone(), Vec::clone);
        }
        if !self.takes_output(&piped) {
            return Ok(None);
        }
        let failed = statuses.iter().rev().find(|&&status| status != 0);
        let status = match failed {
            Some(&failed) if self.shell.option("pipefail") => failed,
            _ => statuses.last().copied().unwrap_or_default(),
        };
        if self.shell.shopt("lastpipe") && !self.shell.option("monitor") {
            self.shell.vars.seed("_", Value::Scalar(last));
        }
        self.output(piped).await?;
        self.piped = Some(statuses);
        Ok(Some(status))
    }

    /// The status `return` ends the body running here with, on its words:
    /// None anywhere else, and for words it refuses.
    fn returned(&self, texts: &[Vec<u8>]) -> Option<i32> {
        if !self.body {
            return None;
        }
        match texts {
            [] => Some(self.shell.status),
            [status] => test_integer(status).map(|status| (status & 0xFF) as i32),
            _ => None,
        }
    }

    /// Run `local` here on names no attribute shapes and the shell keeps
    /// nothing of its own in, in a running function, whose scope takes
    /// them. None changes nothing, for the host to run it.
    async fn local(&mut self, operands: &[usize]) -> Result<Option<i32>, Fault> {
        if !self.shell.vars.in_function() {
            return Ok(None);
        }
        let tree = self.tree;
        let mut words = Vec::new();
        for &operand in operands {
            let (name, value) = plain_assignment(tree, operand)
                .unwrap_or((std::str::from_utf8(tree.text(operand)).unwrap_or(""), None));
            if !self.takes(name) {
                return Ok(None);
            }
            let mut word = name.as_bytes().to_vec();
            if tree.kind(operand) == "variable_assignment" {
                word.push(b'=');
            }
            if let Some(value) = value {
                let Some(value) = self.attempted(value).await else {
                    return Ok(None);
                };
                word.extend(value);
            }
            words.push(word);
        }
        let size = words.iter().map(Vec::len).sum();
        if !Writer::of(self.shell, None).fits(0, size) {
            return Ok(None);
        }
        let last = words.last().cloned().unwrap_or_default();
        let declaration = Declaration {
            cmd: "local".to_owned(),
            flags: Vec::new(),
            plus: Vec::new(),
            operands: words.into_iter().map(Operand::Word).collect(),
            temporaries: Vec::new(),
            subscripts: true,
        };
        let declared =
            run_declaration(self.shell, self.host, self.diagnostics, &declaration).await?;
        self.shell.vars.seed("_", Value::Scalar(last));
        Ok(Some(declared.status))
    }

    /// An assignment's value, expanded as what may yet go to the host.
    async fn attempted(&mut self, node: usize) -> Option<Vec<u8>> {
        self.shell.attempting = true;
        let value = self.expander().assignment(node).await;
        self.shell.attempting = false;
        value.ok().filter(|_| !self.framed_read())
    }

    /// Send on what a statement wrote.
    async fn output(&mut self, wrote: Vec<u8>) -> Result<(), Fault> {
        match &mut self.captured {
            Some(captured) => captured.extend(wrote),
            None if wrote.is_empty() => {}
            None => self.host.write(self.shell, wrote).await?,
        }
        Ok(())
    }

    /// Whether what a statement wrote may go out from here: after what the
    /// construct said before it, and within what a substitution holds.
    fn takes_output(&self, wrote: &[u8]) -> bool {
        let held = self.captured.as_ref().map_or(0, Vec::len);
        (wrote.is_empty() || self.diagnostics.is_empty())
            && (self.captured.is_none() || held + wrote.len() <= FLUSH)
    }

    /// Hand on what the `( )` running wrote, having run in a child shell of
    /// its own (`substitute`).
    fn subshell(&mut self) -> Option<i32> {
        let (_, ran) = self.ran.pop()?;
        if !self.takes_output(&ran.stdout) {
            return None;
        }
        if let Some(captured) = &mut self.captured {
            captured.extend(ran.stdout);
        }
        Some(ran.status)
    }

    /// Run `read` here on the next line of the construct's input, once all
    /// of it has arrived: with no option but `-r`, into plain variables. A
    /// policy that watches `read` has the host run it, and so does a
    /// substitution, whose child shell reads the same input. None reads
    /// nothing, for the host to run it.
    async fn read(
        &mut self,
        ifs: Option<Option<usize>>,
        words: &[usize],
    ) -> Result<Option<i32>, Fault> {
        if self.read.is_none() {
            return Ok(None);
        }
        let Some(mut texts) = self.expanded(words).await else {
            return Ok(None);
        };
        let raw = texts.first().is_some_and(|word| word == b"-r");
        let operands = &texts[usize::from(raw)..];
        let whole = operands.is_empty();
        let mut names = Vec::with_capacity(operands.len().max(1));
        for operand in operands {
            let Ok(name) = std::str::from_utf8(operand) else {
                return Ok(None);
            };
            names.push(name);
        }
        if whole {
            names.push("REPLY");
        }
        if !self.takes("IFS")
            || names
                .iter()
                .any(|name| !self.takes(name) || ifs.is_some() && *name == "IFS")
        {
            return Ok(None);
        }
        let ifs = match ifs {
            None => self.shell.ifs().unwrap_or(IFS_DEFAULT).to_vec(),
            Some(None) => Vec::new(),
            Some(Some(value)) if self.draws(&[value]) => return Ok(None),
            Some(Some(value)) => match self.attempted(value).await {
                Some(value) => value,
                None => return Ok(None),
            },
        };
        if !self.host.admit(self.shell, b"read", &texts, None).await? {
            return Ok(None);
        }
        let Some(line) = self.host.read().await? else {
            return Ok(None);
        };
        if self.body
            && let Some(read) = &mut self.read
        {
            read.extend_from_slice(&line);
            read.push(b'\n');
        }
        let mut values = if whole {
            vec![if raw || !line.contains(&b'\\') {
                line
            } else {
                read_text(&line, raw)
            }]
        } else {
            read_fields(&line, &ifs, names.len(), raw)
        }
        .into_iter();
        for name in names {
            let value = Value::Scalar(values.next().unwrap_or_default());
            Writer::of(self.shell, Some(&mut *self.diagnostics))
                .set(name, value, true, None, None)?;
        }
        let last = texts.pop().unwrap_or_else(|| b"read".to_vec());
        self.shell.vars.seed("_", Value::Scalar(last));
        Ok(Some(0))
    }

    /// Whether `read` stores into `name` as it is: a variable no attribute
    /// shapes and the shell keeps nothing of its own in.
    fn takes(&self, name: &str) -> bool {
        let plain = self.shell.vars.record(name).is_none_or(|var| {
            var.attrs & !EXPORT == 0 && matches!(var.value, None | Some(Value::Scalar(_)))
        });
        plain
            && is_name(name.as_bytes())
            && !self.shell.vars.hidden(name)
            && !DRAWN.contains(&name)
            && !FRAMED.contains(&name)
            && !["OPTIND", "PIPESTATUS"].contains(&name)
    }

    /// Whether the statement running read what only the host knows of it,
    /// its line or its call's frame, by whatever name.
    fn framed_read(&self) -> bool {
        self.inner && self.shell.vars.frame_read()
    }

    /// Whether words read a variable of `DRAWN`, which they read once, on
    /// the host.
    fn draws(&self, words: &[usize]) -> bool {
        let mut names = Vec::new();
        for &word in words {
            read_names(self.tree, word, &mut names);
        }
        names
            .iter()
            .any(|read| DRAWN.contains(&self.shell.vars.target(read)))
    }

    /// A command's words, expanded, when it may run here at all.
    async fn expanded(&mut self, words: &[usize]) -> Option<Vec<Vec<u8>>> {
        if self.draws(words) {
            return None;
        }
        let mut fields = Vec::new();
        for &word in words {
            self.shell.attempting = true;
            let expanded = self.expander().fields(word).await;
            self.shell.attempting = false;
            fields.extend(expanded.ok()?);
        }
        let live = |field: &Field| {
            field
                .0
                .iter()
                .any(|(run, quoted)| !quoted && run.iter().any(|byte| b"*?[(".contains(byte)))
        };
        if fields.iter().any(live) || self.framed_read() {
            return None;
        }
        Some(fields.iter().map(Field::text).collect())
    }

    /// Run a test's list, whose result joins the construct's `whole` unless
    /// it runs inside a loop's test.
    async fn tested(&mut self, list: usize, whole: bool) -> Result<Ran, Fault> {
        let outer = (self.test, self.whole);
        (self.test, self.whole) = (true, outer.1 && whole);
        let ran = self.list(list).await;
        (self.test, self.whole) = outer;
        ran
    }

    async fn list(&mut self, list: usize) -> Result<Ran, Fault> {
        let test = self.test;
        let found = list >= self.held;
        if found && self.statements[list].as_ref().is_none_or(Vec::is_empty) {
            if !test {
                self.status = Some(0);
            }
            return Ok(Ran {
                status: 0,
                unwound: Unwound::None,
                exiting: false,
            });
        }
        let mut start = 0;
        let statements = self
            .quick
            .get(list)
            .cloned()
            .flatten()
            .filter(|_| self.plain());
        // The host checks for a cancel, lets others run and keeps the clock
        // as the lists go by here; a trap waiting for it takes the list.
        if let Some(statements) = statements
            && !self.host.turn(self.shell).await?
        {
            let mut status = 0;
            let mut stopped = None;
            let mut hosted = false;
            for statement in statements.iter() {
                // A trap waiting since a statement's expansion paused runs
                // before the next statement: the host takes the rest.
                if self.host.waiting() {
                    stopped = Some(statement.at);
                    break;
                }
                // A nested construct may have run a list on the host, which
                // can turn on an option that watches the rest.
                if hosted && !self.plain() {
                    stopped = Some(statement.at);
                    break;
                }
                self.inner = found || self.captured.is_some();
                let Some(ended) = self.quick(statement).await? else {
                    stopped = Some(statement.at);
                    break;
                };
                hosted = matches!(statement.action, Action::Construct(_));
                if ended.unwound != Unwound::None || ended.exiting {
                    // The host ran what unwinds and holds its status, but for a
                    // `return`, which ends the body this walk runs.
                    self.status = None;
                    return Ok(ended);
                }
                status = ended.status;
                self.pending = Some(if matches!(statement.action, Action::Construct(_)) {
                    // No pipeline of its own: `PIPESTATUS` stays as the last
                    // one it ran left it.
                    self.shell.status = status;
                    (status, self.pending.take().and_then(|(_, piped)| piped))
                } else {
                    let piped = self.piped.take().unwrap_or_else(|| vec![status]);
                    self.shell.record_pipeline(status, piped.clone());
                    (status, Some(piped))
                });
            }
            start = stopped.unwrap_or_default();
            if stopped.is_none() {
                if !test {
                    self.status = Some(status);
                }
                return Ok(Ran {
                    status,
                    unwound: Unwound::None,
                    exiting: false,
                });
            }
        }
        if self.captured.take().is_some() {
            return Err(Fault::Host("the host runs what holds the list"));
        }
        let nodes = if found {
            self.statements[list]
                .iter()
                .flatten()
                .skip(start)
                .map(|&(node, _)| node)
                .collect()
        } else {
            Vec::new()
        };
        let run = ListRun {
            list,
            nodes,
            test,
            whole: self.whole,
            start,
            pending: self.pending.take(),
            framed: self.framed,
            said: std::mem::take(self.diagnostics),
            unread: self.read.as_mut().map(std::mem::take).unwrap_or_default(),
        };
        let ran = self.host.run(self.shell, run).await?;
        if !test {
            self.status = None;
        }
        Ok(ran)
    }

    fn expander(&mut self) -> Expander<'_, H> {
        let room = self.shell.memory_room;
        Expander {
            shell: &mut *self.shell,
            host: &mut *self.host,
            tree: self.tree,
            diagnostics: &mut *self.diagnostics,
            room,
            ran: &self.ran,
        }
    }

    async fn conditional(
        &mut self,
        branches: &[(usize, usize)],
        otherwise: usize,
    ) -> Result<Ran, Fault> {
        for &(test, body) in branches {
            let tested = self.tested(test, true).await?;
            if tested.unwound != Unwound::None {
                return Ok(tested);
            }
            if tested.status == 0 {
                return self.list(body).await;
            }
        }
        self.list(otherwise).await
    }

    async fn repeat(&mut self, test: usize, body: usize, until: bool) -> Result<Control, Fault> {
        while !self.noexec() {
            let tested = self.tested(test, false).await?;
            match turn(&tested) {
                Turn::Up(unwound) => return Ok(Control::left(unwound)),
                Turn::Leave => break,
                Turn::On if tested.unwound != Unwound::None => continue,
                Turn::On => {}
            }
            if (tested.status == 0) == until {
                break;
            }
            let ran = self.list(body).await?;
            match turn(&ran) {
                Turn::Up(unwound) => return Ok(Control::left(unwound)),
                Turn::Leave => break,
                Turn::On => {}
            }
        }
        Ok(Control::default())
    }

    async fn each(
        &mut self,
        variable: &str,
        values: Vec<Vec<u8>>,
        head: &[u8],
        body: usize,
    ) -> Result<Control, Fault> {
        let voice = self.shell.vars.voice().to_vec();
        if self.shell.vars.is_readonly(variable, true) {
            if !values.is_empty() {
                self.trace(head);
            }
            let line = voiced(&voice, &format!("{variable}: readonly variable\n"));
            return Ok(Control::refused(line));
        }
        for value in values {
            if self.noexec() {
                break;
            }
            self.trace(head);
            let landed = Writer::of(self.shell, Some(&mut *self.diagnostics)).set(
                variable,
                Value::Scalar(value),
                true,
                None,
                None,
            );
            match landed {
                Ok(()) => {}
                Err(Fault::Hidden(name)) => return Ok(Control::refused(denied(&name))),
                Err(Fault::Arith(error)) => {
                    return Err(Signal::arith(&voice, &error, "", true).into());
                }
                Err(fault) => return Err(fault),
            }
            let ran = self.list(body).await?;
            match turn(&ran) {
                Turn::Up(unwound) => return Ok(Control::left(unwound)),
                Turn::Leave => break,
                Turn::On => {}
            }
        }
        Ok(Control::default())
    }

    async fn slot_text(&mut self, slot: &Slot) -> Result<Vec<u8>, Fault> {
        let tree = self.tree;
        let (Some(&first), Some(&last)) = (slot.parts.first(), slot.parts.last()) else {
            return Ok(Vec::new());
        };
        let end = slot
            .closer
            .map_or(tree.nodes[last].end, |closer| tree.nodes[closer].start)
            as usize;
        let mut text = Vec::new();
        let mut at = tree.nodes[first].start as usize;
        for &part in &slot.parts {
            let node = tree.nodes[part];
            text.extend_from_slice(&tree.source[at..node.start as usize]);
            if node.named {
                text.extend(self.expander().arith(part).await?);
            } else {
                text.extend_from_slice(&tree.source[node.start as usize..node.end as usize]);
            }
            at = node.end as usize;
        }
        text.extend_from_slice(&tree.source[at..end]);
        Ok(text)
    }

    async fn slot(&mut self, slot: &Option<Slot>, default: i64) -> Result<i64, Fault> {
        let Some(slot) = slot else {
            self.trace(b"(( 1 ))");
            return Ok(default);
        };
        let text = self.slot_text(slot).await?;
        self.trace(&[b"(( ", text.as_slice(), b" ))"].concat());
        Writer::of(self.shell, Some(&mut *self.diagnostics)).arith(&text, false)
    }

    async fn counted(&mut self, slots: &[Option<Slot>; 3], body: usize) -> Result<Control, Fault> {
        self.slot(&slots[0], 0).await?;
        while !self.noexec() {
            if self.slot(&slots[1], 1).await? == 0 {
                break;
            }
            let ran = self.list(body).await?;
            match turn(&ran) {
                Turn::Up(unwound) => return Ok(Control::left(unwound)),
                Turn::Leave => break,
                Turn::On => {}
            }
            self.slot(&slots[2], 0).await?;
        }
        Ok(Control::default())
    }

    /// An expression's failure as the loop reports it, or the fault that
    /// goes on when it ends the shell.
    fn slot_refusal(&self, fault: Fault) -> Result<Control, Fault> {
        let voice = self.shell.vars.voice().to_vec();
        match fault {
            Fault::Arith(
                error @ arith::Error::Arith {
                    subscript: true, ..
                },
            ) => Err(Signal::arith(&voice, &error, "", false).into()),
            Fault::Arith(arith::Error::Readonly {
                name,
                subscript: false,
            })
            | Fault::Readonly {
                name,
                subscript: false,
            } => Ok(Control::refused(voiced(
                &voice,
                &format!("{name}: readonly variable\n"),
            ))),
            Fault::Readonly {
                name,
                subscript: true,
            }
            | Fault::Arith(arith::Error::Readonly {
                name,
                subscript: true,
            }) => Err(Signal::readonly(&voice, &name, true).into()),
            Fault::Arith(error @ arith::Error::Arith { .. }) => {
                let mut line = voiced(&voice, "((: ");
                line.extend(arith_line(&error));
                line.push(b'\n');
                Ok(Control::refused(line))
            }
            Fault::Hidden(name) => {
                let mut line = voice;
                line.extend(denied(&name));
                Ok(Control::refused(line))
            }
            fault => Err(fault),
        }
    }

    async fn case(&mut self, word: Vec<u8>, arms: &[Arm]) -> Result<Ran, Fault> {
        let mut fallthrough = false;
        let mut last = Ran {
            status: 0,
            unwound: Unwound::None,
            exiting: false,
        };
        for arm in arms {
            // An arm a `;;&` left can have changed either for this one.
            let extglob = self.shell.shopt("extglob");
            let utf8 = self.shell.utf8();
            let mut matched = fallthrough;
            for &node in &arm.patterns {
                if matched {
                    break;
                }
                let runs = self.expander().pattern_runs(node).await?;
                if self.framed_read() && self.captured.take().is_some() {
                    return Err(Fault::Host("the host runs what holds the list"));
                }
                let mut compiled = Pattern::default();
                compiled.nocase = self.shell.shopt("nocasematch");
                for (text, quoted) in &runs {
                    compiled.push(text, *quoted, utf8);
                }
                let (host, shell) = (&mut *self.host, &*self.shell);
                let pause = &mut async || host.pause(shell).await;
                matched = pattern::matches(&word, &compiled, extglob, utf8, pause).await?;
            }
            if !matched {
                continue;
            }
            last = self.list(arm.body).await?;
            if last.unwound != Unwound::None {
                return Ok(last);
            }
            fallthrough = arm.fall == Fall::Through;
            if last.exiting || arm.fall == Fall::Stop {
                break;
            }
        }
        Ok(last)
    }
}

/// Run a compound command, the host running each list it picks.
pub async fn run_construct<H: Host + Runs>(
    shell: &mut Shell,
    host: &mut H,
    tree: &Tree,
    diagnostics: &mut Vec<Diagnostic>,
    construct: Construct,
    mut statements: Vec<Option<Vec<(usize, usize)>>>,
) -> Result<Control, Fault> {
    // The host's lists, which an `if` or a `case` names without their
    // statements, come before those found in them.
    let last = match &construct {
        Construct::If {
            branches,
            otherwise,
        } => branches
            .iter()
            .flat_map(|&(test, body)| [test, body])
            .chain([*otherwise])
            .max(),
        Construct::While { test, body, .. } => Some((*test).max(*body)),
        Construct::For { body, .. } | Construct::CFor { body, .. } | Construct::List { body } => {
            Some(*body)
        }
        Construct::Case { arms, .. } => arms.iter().map(|arm| arm.body).max(),
    };
    let held = last.map_or(0, |last| last + 1).max(statements.len());
    statements.resize(held, None);
    let functions = Arc::clone(&shell.functions);
    let quick: Vec<Option<Rc<[Quick]>>> = statements
        .iter()
        .map(|nodes| {
            nodes
                .as_deref()
                .and_then(|nodes| quick_list(tree, nodes, false, &functions))
        })
        .collect();
    let framed = match construct {
        Construct::If { .. } => false,
        Construct::While { .. } => quick.iter().any(Option::is_some),
        _ => true,
    };
    let mut walk = Walk {
        shell,
        host,
        tree,
        diagnostics,
        held,
        statements,
        quick,
        found: HashMap::new(),
        bodies: HashMap::new(),
        body: false,
        test: false,
        whole: true,
        captured: None,
        read: Some(Vec::new()),
        ran: Vec::new(),
        inner: false,
        framed,
        pending: None,
        piped: None,
        status: None,
    };
    let control = match construct {
        Construct::If {
            branches,
            otherwise,
        } => walk
            .conditional(&branches, otherwise)
            .await
            .map(|ran| Control::left(ran.unwound)),
        Construct::While { test, body, until } => walk.repeat(test, body, until).await,
        Construct::For {
            variable,
            values,
            head,
            body,
        } => walk.each(&variable, values, &head, body).await,
        Construct::CFor { slots, body } => match walk.counted(&slots, body).await {
            Err(fault) => walk.slot_refusal(fault),
            done => done,
        },
        Construct::Case { word, arms } => walk
            .case(word, &arms)
            .await
            .map(|ran| Control::left(ran.unwound)),
        Construct::List { body } => walk.list(body).await.map(|ran| Control::left(ran.unwound)),
    }?;
    Ok(Control {
        pending: walk.pending.and_then(|(_, piped)| piped),
        status: walk.status,
        ..control
    })
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::collections::VecDeque;
    use std::sync::Arc;

    use super::*;
    use crate::workspace::expand::Field;
    use crate::workspace::expand::Substitution;
    use crate::workspace::session::{INTEGER, NAMEREF, READONLY, Store};

    thread_local! {
        /// What the last line driven said with its lists.
        static TRACED: RefCell<Vec<Diagnostic>> = const { RefCell::new(Vec::new()) };
    }

    /// A host that answers each list from a script and records the order,
    /// and admits a test as `admits` says, recording what it was asked.
    /// Each test a host was asked to admit: its name and its words.
    type Asked = Vec<(Vec<u8>, Vec<Vec<u8>>)>;

    struct Script {
        answers: VecDeque<Ran>,
        ran: Vec<(usize, bool)>,
        /// Whether what each list the host ran left joins the result whole.
        wholes: Vec<bool>,
        /// What the statements run here left before each list the host ran.
        pending: Vec<Option<(i32, Option<Vec<i32>>)>>,
        starts: Vec<usize>,
        said: Vec<Diagnostic>,
        admits: bool,
        fails: bool,
        asked: Asked,
        turns: usize,
        waiting: bool,
        /// What each `waiting` asked answers, before each statement run here.
        waits: VecDeque<bool>,
        /// What the statements run here wrote, and the lists the host ran
        /// once each piece was written.
        wrote: Vec<(Vec<u8>, usize)>,
        /// The statements each list the host ran named by node.
        nodes: Vec<Vec<usize>>,
        /// The definition of each function a call may run here, by name.
        definitions: Vec<(Vec<u8>, Vec<u8>)>,
        /// Each call the host was asked about: its name and its words.
        called: Asked,
        /// The options each list the host runs turns on.
        sets: Vec<&'static str>,
        /// The lines of the construct's input that have arrived.
        lines: VecDeque<Vec<u8>>,
        /// The stream each command a pipeline stage names runs as, by name.
        streams: Vec<(Vec<u8>, FilterStream)>,
        /// Each stage the host was asked to name a stream for: its name and
        /// its words.
        streamed: Asked,
    }

    impl Script {
        fn new(answers: Vec<Ran>, admits: bool) -> Self {
            Self {
                answers: answers.into(),
                ran: Vec::new(),
                wholes: Vec::new(),
                pending: Vec::new(),
                starts: Vec::new(),
                said: Vec::new(),
                admits,
                fails: false,
                asked: Vec::new(),
                turns: 0,
                waiting: false,
                waits: VecDeque::new(),
                wrote: Vec::new(),
                nodes: Vec::new(),
                definitions: Vec::new(),
                called: Vec::new(),
                sets: Vec::new(),
                lines: VecDeque::new(),
                streams: Vec::new(),
                streamed: Vec::new(),
            }
        }
    }

    impl Host for Script {
        async fn substitute(
            &mut self,
            _shell: &mut Shell,
            _body: &[u8],
            _node: usize,
            _span: Option<(usize, usize)>,
            _read: Option<&[Field]>,
        ) -> Result<Substitution, Fault> {
            Err(Fault::Host("no substitution here"))
        }

        async fn process_substitution(
            &mut self,
            _shell: &mut Shell,
            _node: usize,
        ) -> Result<Vec<u8>, Fault> {
            Err(Fault::Host("no process substitution here"))
        }
    }

    impl Runs for Script {
        async fn run(&mut self, shell: &mut Shell, run: ListRun) -> Result<Ran, Fault> {
            for option in &self.sets {
                shell.options.insert((*option).to_owned(), true);
            }
            self.ran.push((run.list, run.test));
            self.wholes.push(run.whole);
            self.pending.push(run.pending);
            self.starts.push(run.start);
            self.nodes.push(run.nodes);
            self.said.extend(run.said);
            let unread = run.unread.split_inclusive(|&byte| byte == b'\n');
            for line in unread.rev() {
                self.lines.push_front(line[..line.len() - 1].to_vec());
            }
            Ok(self.answers.pop_front().unwrap_or(ran(0)))
        }

        async fn admit(
            &mut self,
            _shell: &mut Shell,
            name: &[u8],
            words: &[Vec<u8>],
            _node: Option<usize>,
        ) -> Result<bool, Fault> {
            self.asked.push((name.to_vec(), words.to_vec()));
            if self.fails {
                return Err(Fault::Host("no admission here"));
            }
            Ok(self.admits)
        }

        async fn call(
            &mut self,
            _shell: &mut Shell,
            name: &[u8],
            words: &[Vec<u8>],
            _node: Option<usize>,
        ) -> Result<Option<Rc<[u8]>>, Fault> {
            self.called.push((name.to_vec(), words.to_vec()));
            Ok(self
                .definitions
                .iter()
                .find_map(|(held, source)| (held == name).then(|| source.as_slice().into())))
        }

        async fn stream(
            &mut self,
            _shell: &mut Shell,
            name: &[u8],
            words: &[Vec<u8>],
            _node: Option<usize>,
        ) -> Result<Option<Rc<FilterStream>>, Fault> {
            self.streamed.push((name.to_vec(), words.to_vec()));
            Ok(self
                .streams
                .iter()
                .find_map(|(held, stream)| (held == name).then(|| Rc::new(stream.clone()))))
        }

        async fn filter(
            &mut self,
            _shell: &mut Shell,
            stream: &FilterStream,
            input: Vec<u8>,
        ) -> Result<Option<(i32, Vec<u8>)>, Fault> {
            Ok(crate::run_filter(
                &stream.kind,
                &stream.config,
                stream.requests,
                input,
            ))
        }

        async fn read(&mut self) -> Result<Option<Vec<u8>>, Fault> {
            Ok(self.lines.pop_front())
        }

        async fn turn(&mut self, _shell: &mut Shell) -> Result<bool, Fault> {
            self.turns += 1;
            Ok(self.waiting)
        }

        fn waiting(&mut self) -> bool {
            self.waits.pop_front().unwrap_or(false)
        }

        async fn write(&mut self, _shell: &Shell, bytes: Vec<u8>) -> Result<(), Fault> {
            self.wrote.push((bytes, self.ran.len()));
            Ok(())
        }
    }

    fn ran(status: i32) -> Ran {
        Ran {
            status,
            unwound: Unwound::None,
            exiting: false,
        }
    }

    fn unwound(unwound: Unwound) -> Ran {
        Ran {
            status: 0,
            unwound,
            exiting: false,
        }
    }

    fn shell() -> Shell {
        Shell::new(Store::new(Arc::new(|| 1)))
    }

    fn drive(
        shell: &mut Shell,
        answers: Vec<Ran>,
        construct: Construct,
    ) -> (Control, Vec<(usize, bool)>) {
        let mut host = Script::new(answers, true);
        let tree = crate::shell::parse::parse(b"");
        let mut diagnostics = Vec::new();
        let control = {
            let done = std::pin::pin!(run_construct(
                shell,
                &mut host,
                &tree,
                &mut diagnostics,
                construct,
                Vec::new(),
            ));
            futures_now(done).unwrap()
        };
        (control, host.ran)
    }

    /// Run a construct over the statements a line parses to, each list its
    /// range of them, and answer what the host saw.
    fn drive_line(
        shell: &mut Shell,
        line: &[u8],
        lists: &[(usize, usize)],
        construct: Construct,
    ) -> (Control, Vec<usize>) {
        let (control, starts, _) = drive_admitting(shell, line, lists, construct, true);
        (control, starts)
    }

    /// `drive_line` with a host that admits tests as `admits` says, and
    /// what it was asked to admit.
    fn drive_admitting(
        shell: &mut Shell,
        line: &[u8],
        lists: &[(usize, usize)],
        construct: Construct,
        admits: bool,
    ) -> (Control, Vec<usize>, Asked) {
        let tree = crate::shell::parse::parse(line);
        let statements: Vec<usize> = tree.named_children(0).collect();
        let lists = lists
            .iter()
            .map(|&(from, to)| Some(statements[from..to].iter().map(|&node| (node, 1)).collect()))
            .collect();
        let mut host = Script::new(Vec::new(), admits);
        let mut diagnostics = Vec::new();
        let control = {
            let done = std::pin::pin!(run_construct(
                shell,
                &mut host,
                &tree,
                &mut diagnostics,
                construct,
                lists,
            ));
            futures_now(done).unwrap()
        };
        TRACED.with(|traced| traced.replace(host.said));
        (control, host.starts, host.asked)
    }

    fn futures_now<T>(future: std::pin::Pin<&mut impl Future<Output = T>>) -> T {
        match future.poll(&mut std::task::Context::from_waker(std::task::Waker::noop())) {
            std::task::Poll::Ready(value) => value,
            std::task::Poll::Pending => panic!("the script host never waits"),
        }
    }

    #[test]
    fn if_runs_the_first_branch_whose_test_holds() {
        let construct = Construct::If {
            branches: vec![(0, 1), (2, 3)],
            otherwise: 4,
        };
        let (_, order) = drive(&mut shell(), vec![ran(1), ran(0)], construct.clone());
        assert_eq!(order, vec![(0, true), (2, true), (3, false)]);
        let (_, order) = drive(&mut shell(), vec![ran(1), ran(1)], construct);
        assert_eq!(order, vec![(0, true), (2, true), (4, false)]);
    }

    #[test]
    fn while_stops_on_a_failing_test_and_until_on_a_passing_one() {
        let until = Construct::While {
            test: 0,
            body: 1,
            until: true,
        };
        let (_, order) = drive(&mut shell(), vec![ran(1), ran(0), ran(0)], until);
        assert_eq!(order, vec![(0, true), (1, false), (0, true)]);
        let loops = Construct::While {
            test: 0,
            body: 1,
            until: false,
        };
        let (_, order) = drive(&mut shell(), vec![ran(1)], loops);
        assert_eq!(order, vec![(0, true)]);
    }

    #[test]
    fn a_deeper_break_goes_on_with_a_level_spent() {
        let construct = Construct::While {
            test: 0,
            body: 1,
            until: false,
        };
        let (control, _) = drive(
            &mut shell(),
            vec![ran(0), unwound(Unwound::Break(3))],
            construct.clone(),
        );
        assert_eq!(control.unwound, Unwound::Break(2));
        let (control, order) = drive(
            &mut shell(),
            vec![ran(0), unwound(Unwound::Continue(1)), ran(1)],
            construct,
        );
        assert_eq!(control.unwound, Unwound::None);
        assert_eq!(order.len(), 3);
    }

    #[test]
    fn an_if_passes_a_break_on_whole() {
        let construct = Construct::If {
            branches: vec![(0, 1)],
            otherwise: 2,
        };
        let (control, _) = drive(
            &mut shell(),
            vec![ran(0), unwound(Unwound::Break(1))],
            construct,
        );
        assert_eq!(control.unwound, Unwound::Break(1));
    }

    #[test]
    fn for_sets_its_variable_each_turn_and_keeps_the_last() {
        let mut shell = shell();
        let construct = Construct::For {
            head: Vec::new(),
            variable: "x".into(),
            values: vec![b"a".to_vec(), b"b".to_vec()],
            body: 0,
        };
        let (_, order) = drive(&mut shell, vec![], construct);
        assert_eq!(order.len(), 2);
        assert_eq!(shell.vars.scalar("x"), Some(&b"b"[..]));
    }

    #[test]
    fn for_refuses_a_readonly_variable_before_its_first_turn() {
        let mut shell = shell();
        shell.vars.seed("x", Value::Scalar(b"1".to_vec()));
        Writer::of(&mut shell, None)
            .mark("x", Some(crate::workspace::session::READONLY), true, true)
            .unwrap();
        let construct = Construct::For {
            head: Vec::new(),
            variable: "x".into(),
            values: vec![b"a".to_vec()],
            body: 0,
        };
        let (control, order) = drive(&mut shell, vec![], construct);
        assert!(control.failed);
        assert_eq!(control.said, b"bash: x: readonly variable\n");
        assert!(order.is_empty());
    }

    #[test]
    fn exiting_stops_a_loop_after_its_body() {
        let construct = Construct::For {
            head: Vec::new(),
            variable: "x".into(),
            values: vec![b"a".to_vec(), b"b".to_vec()],
            body: 0,
        };
        let stopping = Ran {
            exiting: true,
            ..ran(1)
        };
        let (_, order) = drive(&mut shell(), vec![stopping], construct);
        assert_eq!(order.len(), 1);
    }

    #[test]
    fn a_loop_of_arithmetic_runs_inside_it() {
        let mut shell = shell();
        let construct = Construct::While {
            test: 0,
            body: 1,
            until: false,
        };
        let (control, starts) = drive_line(
            &mut shell,
            b"((i<3)); ((i++))",
            &[(0, 1), (1, 2)],
            construct,
        );
        assert!(starts.is_empty());
        assert_eq!(shell.vars.scalar("i"), Some(&b"3"[..]));
        assert_eq!((control.pending, control.status), (Some(vec![1]), Some(0)));
    }

    #[test]
    fn a_statement_that_cannot_run_here_goes_to_the_host_once() {
        let mut shell = shell();
        let construct = Construct::For {
            variable: "v".to_owned(),
            head: Vec::new(),
            values: vec![b"1".to_vec()],
            body: 0,
        };
        let (_, starts) = drive_line(&mut shell, b"((x++)); ((1/0))", &[(0, 2)], construct);
        assert_eq!(starts, vec![1]);
        assert_eq!(shell.vars.scalar("x"), Some(&b"1"[..]));
    }

    #[test]
    fn a_comment_keeps_the_host_at_the_statement_that_failed() {
        let mut shell = shell();
        let construct = Construct::For {
            variable: "v".to_owned(),
            head: Vec::new(),
            values: vec![b"1".to_vec()],
            body: 0,
        };
        let line = b"# c\n((x++))\n((1/0))";
        let (_, starts) = drive_line(&mut shell, line, &[(0, 3)], construct);
        assert_eq!(starts, vec![2]);
        assert_eq!(shell.vars.scalar("x"), Some(&b"1"[..]));
    }

    #[test]
    fn an_expansion_that_would_write_lands_nothing_before_the_host_runs_it() {
        let mut shell = shell();
        let construct = Construct::For {
            variable: "v".to_owned(),
            head: Vec::new(),
            values: vec![b"1".to_vec()],
            body: 0,
        };
        let line = b"(( $((x++)) / 0 ))";
        let (_, starts) = drive_line(&mut shell, line, &[(0, 1)], construct);
        assert_eq!(starts, vec![0]);
        assert_eq!(shell.vars.scalar("x"), None);
    }

    #[test]
    fn a_line_runs_its_statements_once_and_hands_back_what_it_cannot() {
        // `read` waits for a line the script host never has, so the line
        // goes back to the host from it, the statement before it run here.
        let mut shell = shell();
        let construct = Construct::List { body: 0 };
        let (control, starts) = drive_line(&mut shell, b"x=1; y=$x", &[(0, 2)], construct.clone());
        assert_eq!((control.status, starts), (Some(0), Vec::new()));
        assert_eq!(shell.vars.scalar("y"), Some(&b"1"[..]));
        let (_, starts) = drive_line(&mut shell, b"x=2; read r; x=3", &[(0, 3)], construct);
        assert_eq!(starts, vec![1]);
        assert_eq!(shell.vars.scalar("x"), Some(&b"2"[..]));
    }

    #[test]
    fn a_line_runs_here_when_no_statement_would_go_back_wherever_it_stands() {
        let quick = |line: &[u8], functions: &[(&str, &str)], option: &str| {
            let tree = crate::shell::parse::parse(line);
            let nodes: Vec<usize> = tree.named_children(0).collect();
            let functions: Vec<(Vec<u8>, Vec<u8>)> = functions
                .iter()
                .map(|(name, source)| (name.as_bytes().to_vec(), source.as_bytes().to_vec()))
                .collect();
            super::quick(&tree, &nodes, &functions, |name| name == option, false)
        };
        let f = [("f", "f() { echo $1; }")];
        assert!(quick(b"echo a; x=1; [ $x = 1 ]; printf '%s|' a", &[], ""));
        assert!(quick(b"f a; echo $(f b)", &f, ""));
        assert!(quick(b"echo a | cut -c1; echo $x | sed s/1/x/", &[], ""));
        assert!(!quick(b"echo a", &[], "nounset"));
        assert!(!quick(b"x=1", &[], "errexit"));
        for line in [
            &b"(true)"[..],
            b"if [ $x ]; then echo t; fi",
            b"case a in a) echo a;; esac",
            b"return 1",
            b"printf '%5s' a",
            b"echo -e 'a\\tb'",
            b"g",
            b"echo a | cat",
            b"cat | echo a",
            b"cd /",
        ] {
            assert!(
                !quick(line, &[("g", "g() { cat /x; }")], ""),
                "{}",
                String::from_utf8_lossy(line)
            );
        }
        let tree = crate::shell::parse::parse(b"echo a");
        let nodes: Vec<usize> = tree.named_children(0).collect();
        assert!(!super::quick(&tree, &nodes, &[], |_| false, true));
    }

    #[test]
    fn a_traced_shell_runs_every_list_on_the_host() {
        let mut shell = shell();
        shell.options.insert("xtrace".to_owned(), true);
        let construct = Construct::For {
            variable: "v".to_owned(),
            head: b"for v in 1".to_vec(),
            values: vec![b"1".to_vec(), b"2".to_vec()],
            body: 0,
        };
        let (_, starts) = drive_line(&mut shell, b"((x++))", &[(0, 1)], construct);
        assert_eq!(starts, vec![0, 0]);
        assert_eq!(shell.vars.scalar("x"), None);
        let line = Diagnostic::Bytes(b"+ for v in 1\n".to_vec());
        assert_eq!(TRACED.with(RefCell::take), vec![line.clone(), line]);
    }

    #[test]
    fn only_what_expands_quietly_is_quick() {
        let quick = |line: &[u8]| {
            let tree = crate::shell::parse::parse(line);
            let nodes: Vec<(usize, usize)> = tree.named_children(0).map(|node| (node, 1)).collect();
            quick_list(&tree, &nodes, false, &[]).is_some()
        };
        assert!(quick(b"((i++)); x=$i; y=\"$a-b\"; z=$((i+1)); w=${v}"));
        assert!(quick(
            b"x=${y#a}; x=${y##*/}; x=${y%.*}; x=${y%%$p}; x=${#y}; x=${y:-z}; x=${y-\"a b\"}; \
              x=${y:+$z}; x=${y/a/b}; x=${y//a}; x=${y/#a/b}; x=${y^^}; x=${y,}; x=${1#a}; x=${@%a}"
        ));
        for line in [
            &b"x=$(date)"[..],
            b"((i+=$(date)))",
            b"x=${y:=z}",
            b"x=${y:?}",
            b"x=${y:1}",
            b"x=${!y}",
            b"x=${y@Q}",
            b"x=${y#$(d)}",
            b"x=${y#`d`}",
            b"x=${y%${z:=a}}",
            b"x=${a[0]#x}",
            b"x=${#a[@]}",
            b"PIPESTATUS=1",
            b"x+=1",
            b"a[0]=1",
            b"x=(1 2)",
            b"OPTIND=1",
            b"cat",
            b"x=1 &",
        ] {
            assert!(!quick(line), "{}", String::from_utf8_lossy(line));
        }
    }

    #[test]
    fn a_test_whose_words_expand_quietly_is_quick() {
        let quick = |line: &[u8]| {
            let tree = crate::shell::parse::parse(line);
            let nodes: Vec<(usize, usize)> = tree.named_children(0).map(|node| (node, 1)).collect();
            quick_list(&tree, &nodes, false, &[]).is_some()
        };
        assert!(quick(
            b"[ $i -lt 3 ]; test -n \"$a\"; [ \"${b}\" = x ]; [ ]"
        ));
        assert!(quick(b"echo $i; printf '%s\\n' \"$i\"; :; true; false"));
        assert!(quick(b"[ ${x:-y} ]; echo ${x#a} ${#x} $((x + 1))"));
        assert!(quick(b"echo $i | sed s/1/x/ | tr x y; printf a | cut -c1"));
        for line in [
            &b"[ $(date) = x ]"[..],
            b"echo $(date)",
            b"printf x > f",
            b"echo x | cat",
            b"echo x | true",
            b"cat | echo x",
            b"echo x |& cat",
            b"echo x | read y",
            b"echo x | cat > f",
            b"echo x | return",
            b"[ x ] 2>/dev/null",
            b"X=1 [ a ]",
            b"'[' a ]",
            b"[ ${x:-$(y)} ]",
            b"[ a ] &",
        ] {
            assert!(!quick(line), "{}", String::from_utf8_lossy(line));
        }
    }

    #[test]
    fn a_loop_testing_in_brackets_runs_inside_it_asking_each_test() {
        let mut shell = shell();
        shell.vars.seed("i", Value::Scalar(b"0".to_vec()));
        let construct = Construct::While {
            test: 0,
            body: 1,
            until: false,
        };
        let (_, starts, asked) = drive_admitting(
            &mut shell,
            b"[ $i -lt 3 ]; i=$((i+1))",
            &[(0, 1), (1, 2)],
            construct,
            true,
        );
        assert!(starts.is_empty());
        assert_eq!(shell.vars.scalar("i"), Some(&b"3"[..]));
        assert_eq!(asked.len(), 4);
        let words = [&b"3"[..], b"-lt", b"3", b"]"].map(<[u8]>::to_vec).to_vec();
        assert_eq!(asked[3], (b"[".to_vec(), words));
    }

    #[test]
    fn a_quick_loop_takes_a_host_turn_for_each_list_and_hands_it_none() {
        let mut shell = shell();
        shell.vars.seed("i", Value::Scalar(b"0".to_vec()));
        let mut host = Script::new(Vec::new(), true);
        let ran = drive_host(&mut shell, b"(( i < 200 )); i=$((i+1))", &mut host);
        assert!(ran.is_ok());
        assert_eq!(shell.vars.scalar("i"), Some(&b"200"[..]));
        assert!(host.ran.is_empty());
        assert_eq!(host.turns, 401);
    }

    #[test]
    fn a_trap_waiting_for_the_host_takes_the_next_list() {
        let mut shell = shell();
        shell.vars.seed("i", Value::Scalar(b"0".to_vec()));
        let mut host = Script::new(vec![ran(1)], true);
        host.waiting = true;
        let ran = drive_host(&mut shell, b"(( i < 200 )); i=$((i+1))", &mut host);
        assert!(ran.is_ok());
        assert_eq!(host.ran, vec![(0, true)]);
        assert_eq!(shell.vars.scalar("i"), Some(&b"0"[..]));
    }

    #[test]
    fn a_trap_a_pause_heard_of_takes_the_rest_of_a_line() {
        // A signal that arrived while the first statement's expansion paused
        // has its trap run before the next one: the host runs the rest.
        let mut shell = shell();
        let tree = crate::shell::parse::parse(b"x=1; y=2; z=3");
        let lists = vec![Some(tree.named_children(0).map(|node| (node, 1)).collect())];
        let mut host = Script::new(Vec::new(), true);
        host.waits = VecDeque::from([false, true]);
        let mut diagnostics = Vec::new();
        {
            let done = std::pin::pin!(run_construct(
                &mut shell,
                &mut host,
                &tree,
                &mut diagnostics,
                Construct::List { body: 0 },
                lists,
            ));
            futures_now(done).unwrap();
        }
        assert_eq!(host.starts, vec![1]);
        assert_eq!(shell.vars.scalar("x"), Some(&b"1"[..]));
        assert_eq!(shell.vars.scalar("y"), None);
    }

    #[test]
    fn a_host_that_fails_a_tests_admission_stops_the_loop() {
        let mut shell = shell();
        shell.vars.seed("i", Value::Scalar(b"0".to_vec()));
        let mut host = Script::new(Vec::new(), true);
        host.fails = true;
        let ran = drive_host(&mut shell, b"[ $i -lt 3 ]; i=$((i+1))", &mut host);
        assert!(matches!(ran, Err(Fault::Host(_))));
        assert_eq!(host.asked.len(), 1);
        assert!(host.ran.is_empty());
        assert_eq!(shell.vars.scalar("i"), Some(&b"0"[..]));
    }

    /// A `while` of a line's two statements, its test and its body, on
    /// `host`.
    fn drive_host(shell: &mut Shell, line: &[u8], host: &mut Script) -> Result<Control, Fault> {
        let tree = crate::shell::parse::parse(line);
        let statements: Vec<usize> = tree.named_children(0).collect();
        let lists = statements
            .iter()
            .map(|&node| Some(vec![(node, 1)]))
            .collect();
        let mut diagnostics = Vec::new();
        let construct = Construct::While {
            test: 0,
            body: 1,
            until: false,
        };
        let done = std::pin::pin!(run_construct(
            shell,
            host,
            &tree,
            &mut diagnostics,
            construct,
            lists,
        ));
        futures_now(done)
    }

    /// Run `line` as the body of a `for` over `values` with `v` its
    /// variable, a host admitting every command; the host's record.
    fn drive_for(shell: &mut Shell, line: &[u8], values: &[&[u8]]) -> (Control, Script) {
        drive_answering(shell, line, values, Vec::new())
    }

    /// `drive_for` with a host answering its lists from `answers`.
    fn drive_answering(
        shell: &mut Shell,
        line: &[u8],
        values: &[&[u8]],
        answers: Vec<Ran>,
    ) -> (Control, Script) {
        drive_calling(shell, line, values, &[], answers)
    }

    /// `drive_answering` in a session holding the functions `definitions`
    /// names too, each by its name and its definition.
    fn drive_calling(
        shell: &mut Shell,
        line: &[u8],
        values: &[&[u8]],
        definitions: &[(&[u8], &[u8])],
        answers: Vec<Ran>,
    ) -> (Control, Script) {
        Arc::make_mut(&mut shell.functions)
            .extend(definitions.iter().map(|(name, _)| name.to_vec()));
        let tree = crate::shell::parse::parse(line);
        let nodes = tree.named_children(0).map(|node| (node, 1)).collect();
        let construct = Construct::For {
            variable: "v".to_owned(),
            head: Vec::new(),
            values: values.iter().map(|value| value.to_vec()).collect(),
            body: 0,
        };
        let mut host = Script::new(answers, true);
        host.definitions = definitions
            .iter()
            .map(|(name, source)| (name.to_vec(), source.to_vec()))
            .collect();
        let mut diagnostics = Vec::new();
        let control = {
            let done = std::pin::pin!(run_construct(
                shell,
                &mut host,
                &tree,
                &mut diagnostics,
                construct,
                vec![Some(nodes)],
            ));
            futures_now(done).unwrap()
        };
        (control, host)
    }

    /// The node of `kind` that reads `text` in the parse of `line`.
    fn node_of(line: &[u8], kind: &str, text: &[u8]) -> usize {
        let tree = crate::shell::parse::parse(line);
        (0..tree.nodes.len())
            .find(|&node| tree.kind(node) == kind && tree.text(node) == text)
            .unwrap()
    }

    #[test]
    fn a_call_inside_a_loop_runs_its_body_here_on_its_words() {
        let mut shell = shell();
        let (control, host) = drive_calling(
            &mut shell,
            b"f $v z",
            &[b"1", b"2"],
            &[(b"f", b"f() {\n  # c\n  r=$1\n  echo \"$#:$1:$2:$*\"\n}")],
            Vec::new(),
        );
        assert!(host.ran.is_empty());
        assert_eq!(wrote(&host), b"2:1:z:1 z\n2:2:z:2 z\n");
        assert_eq!(host.called.len(), 2);
        assert_eq!(shell.vars.scalar("r"), Some(&b"2"[..]));
        assert_eq!(shell.vars.scalar("_"), Some(&b"z"[..]));
        assert!(shell.calls.is_empty());
        assert_eq!(control.status, Some(0));
    }

    /// A `while` of a line's two statements on the lines that arrived,
    /// and what the host saw.
    fn drive_reading(shell: &mut Shell, line: &[u8], lines: &[&[u8]]) -> Script {
        let mut host = Script::new(vec![ran(1)], true);
        host.lines = lines.iter().map(|line| line.to_vec()).collect();
        drive_host(shell, line, &mut host).unwrap();
        host
    }

    #[test]
    fn read_takes_each_line_that_arrived_and_waits_for_the_next_on_the_host() {
        let mut shell = shell();
        let host = drive_reading(
            &mut shell,
            b"read a b; echo \"$a|$b|$_\"",
            &[b" x  y z ", b"q\\ r s", b"w"],
        );
        assert_eq!(wrote(&host), b"x|y z|b\nq r|s|b\nw||b\n");
        assert_eq!(host.ran, vec![(0, true)]);
        assert_eq!(
            host.asked
                .iter()
                .filter(|(name, _)| name == b"read")
                .count(),
            4
        );
    }

    #[test]
    fn read_splits_on_the_ifs_before_it_and_keeps_a_raw_line() {
        let mut shell = shell();
        shell.vars.seed("d", Value::Scalar(b",".to_vec()));
        let host = drive_reading(&mut shell, b"IFS= read -r a; echo \"$a\"", &[b" x\\y "]);
        assert_eq!(wrote(&host), b" x\\y \n");
        let host = drive_reading(&mut shell, b"IFS=$d read a b; echo \"$a|$b\"", &[b"x y,z"]);
        assert_eq!(wrote(&host), b"x y|z\n");
        assert!(shell.vars.record("IFS").is_none());
        let host = drive_reading(&mut shell, b"read; echo \"$REPLY\"", &[b" x  y "]);
        assert_eq!(wrote(&host), b" x  y \n");
    }

    #[test]
    fn a_read_that_may_refuse_takes_no_line_here() {
        for line in [
            &b"read -n 1 a; :"[..],
            b"read 'a[1]'; :",
            b"read 1a; :",
            b"read R; :",
            b"read N; :",
            b"read OPTIND; :",
            b"IFS=, read IFS; :",
            b"LC_ALL=C read a; :",
            b"IFS=, echo; :",
        ] {
            let mut shell = shell();
            shell.vars.seed("R", Value::Scalar(Vec::new()));
            shell.vars.set_attr("R", Some(READONLY), true);
            shell.vars.seed("N", Value::Scalar(Vec::new()));
            shell.vars.set_attr("N", Some(INTEGER), true);
            let host = drive_reading(&mut shell, line, &[b"x"]);
            let text = String::from_utf8_lossy(line);
            assert_eq!(host.ran, vec![(0, true)], "{text}");
            assert_eq!(host.lines.len(), 1, "{text}");
        }
    }

    #[test]
    fn a_substitution_runs_here_in_a_shell_of_its_own() {
        let mut shell = shell();
        let (control, host) = drive_calling(
            &mut shell,
            b"x=$(x=in; f $v; echo \"$x\")$(false); echo \"$? $x $(echo a b) \"; y=$(false)",
            &[b"1", b"2"],
            &[(b"f", b"f() { printf '%s-' $1; }")],
            Vec::new(),
        );
        assert!(host.ran.is_empty());
        assert_eq!(wrote(&host), b"1 1-in a b \n1 2-in a b \n");
        assert_eq!(control.status, Some(1));
        assert_eq!(control.pending, Some(vec![1]));
    }

    #[test]
    fn a_subshell_runs_here_where_its_output_cannot_meet_a_closed_pipe() {
        let mut shell = shell();
        let (control, host) = drive_calling(
            &mut shell,
            b"(x=in; (false)); y=$(x=in; (f $v; (echo \"$x\")); (false); echo \"$?\"); echo \"$? [$x] $y\"; (false)",
            &[b"1", b"2"],
            &[(b"f", b"f() { printf '%s-' $1; }")],
            Vec::new(),
        );
        assert!(host.ran.is_empty());
        assert_eq!(wrote(&host), b"0 [] 1-in\n1\n0 [] 2-in\n1\n");
        assert_eq!(control.status, Some(1));
        assert_eq!(control.pending, Some(vec![1]));
    }

    #[test]
    fn a_substitution_lets_others_run_as_its_lists_go_by() {
        let (_, host) = drive_calling(
            &mut shell(),
            b"x=$(f; f)",
            &[b"1"],
            &[(b"f", b"f() { :; }")],
            Vec::new(),
        );
        assert!(host.ran.is_empty());
        assert_eq!(host.turns, 4);
    }

    #[test]
    fn a_statement_whose_substitution_needs_the_host_goes_to_it_whole() {
        for line in [
            &b"x=$(cat f)"[..],
            b"x=`echo a`",
            b"x=$(echo a; read b)",
            b"x=$(echo *)",
            b"x=$(echo $LINENO)",
            b"x=$(p=$BASHPID; echo $p)",
            b"x=${y:-$(echo a)}",
            b"x=$(echo a; g)",
            b"x=$(case a in $(echo a)) echo b;; esac)",
            b"x=$(case a in <(echo a)) echo b;; esac)",
            b"x=$(case a in $((1/0))) echo b;; esac)",
            b"x=$(h)",
            b"(cat f)",
            b"(x=a; read c)",
            b"((1/0); x=a)",
            b"(h)",
            b"(echo a)",
            b"(x=a; (printf b))",
            b"(if true; then echo a; fi)",
        ] {
            let mut shell = shell();
            shell.status = 3;
            let (_, host) = drive_calling(
                &mut shell,
                line,
                &[b"1"],
                &[
                    (b"g", b"g() { echo b; cat f; }"),
                    (b"h", b"h() { y=$(if true; then h; fi); }"),
                ],
                Vec::new(),
            );
            let text = String::from_utf8_lossy(line);
            assert_eq!(host.starts, vec![0], "{text}");
            assert_eq!(host.pending, vec![None], "{text}");
            assert!(host.wrote.is_empty(), "{text}");
            assert_eq!(shell.status, 3, "{text}");
            assert!(shell.vars.record("x").is_none(), "{text}");
        }
    }

    #[test]
    fn what_a_statement_runs_next_reads_its_substitutions_status() {
        let line = b"case $(false) in '') cat f;; esac";
        let (_, host) = drive_calling(&mut shell(), line, &[b"1"], &[], Vec::new());
        assert_eq!(host.pending, vec![Some((1, None))]);
        let definitions: [(&[u8], &[u8]); 2] = [
            (b"f", b"f() { echo $?; }"),
            (b"g", b"g() { echo $?; echo *; }"),
        ];
        let line = b"f $(false); g $(false)";
        let (_, host) = drive_calling(&mut shell(), line, &[b"1"], &definitions, Vec::new());
        assert_eq!(wrote(&host), b"1\n");
        // The host runs the second whole, its substitution again.
        assert_eq!(host.starts, [1]);
        assert_eq!(host.pending, vec![Some((0, Some(vec![0])))]);
    }

    #[test]
    fn a_call_on_no_words_leaves_its_name_in_the_last_word() {
        let mut shell = shell();
        let (_, host) = drive_calling(
            &mut shell,
            b"k",
            &[b"1"],
            &[(b"k", b"k() { :; }")],
            Vec::new(),
        );
        assert!(host.ran.is_empty());
        assert_eq!(shell.vars.scalar("_"), Some(&b"k"[..]));
    }

    #[test]
    fn a_body_statement_that_cannot_run_here_sends_the_call_to_the_host_whole() {
        let mut shell = shell();
        shell.vars.seed("RANDOM", Value::Scalar(b"1".to_vec()));
        let (control, host) = drive_calling(
            &mut shell,
            b"f a",
            &[b"1"],
            &[(b"f", b"f() { local y=$RANDOM; x=$1; echo b; echo *; }")],
            vec![ran(4)],
        );
        assert_eq!(host.ran, [(0, false)]);
        assert_eq!(host.starts, [0]);
        assert!(host.wrote.is_empty());
        assert_eq!(shell.vars.scalar("x"), None);
        assert_eq!(shell.vars.scalar("RANDOM"), Some(&b"1"[..]));
        assert!(shell.calls.is_empty() && !shell.vars.in_function());
        assert_eq!(control.status, None);
    }

    #[test]
    fn a_call_reads_the_loops_input_and_gives_it_back_when_the_host_runs_it() {
        for (body, left, x) in [
            (&b"read x; read y"[..], &[&b"c"[..]][..], Some(&b"a"[..])),
            (b"read x; read y; echo *", &[b"a", b"b", b"c"], None),
            (b"read x; y=$(read z; echo $z)", &[b"a", b"b", b"c"], None),
        ] {
            let mut shell = shell();
            shell.functions = Arc::new(vec![b"f".to_vec()]);
            let mut host = Script::new(vec![ran(1), ran(1)], true);
            host.definitions = vec![(b"f".to_vec(), [b"f() { ", body, b"; }"].concat())];
            host.lines = [b"a", b"b", b"c"]
                .iter()
                .map(|line| line.to_vec())
                .collect();
            drive_host(&mut shell, b"f\nfalse", &mut host).unwrap();
            let shown = String::from_utf8_lossy(body);
            assert_eq!(shell.vars.scalar("x"), x, "{shown}");
            assert_eq!(host.lines, left, "{shown}");
        }
    }

    #[test]
    fn a_call_whose_case_reads_its_frame_by_another_name_goes_to_the_host() {
        let mut shell = shell();
        shell.vars.seed("r", Value::Scalar(b"FUNCNAME".to_vec()));
        shell.vars.set_attr("r", Some(NAMEREF), true);
        let definition = b"f() { x=1; case f in \"$r\") echo yes;; *) echo no;; esac; }";
        let (_, host) = drive_calling(&mut shell, b"f", &[b"1"], &[(b"f", definition)], vec![]);
        assert_eq!(host.ran, [(0, false)]);
        assert!(host.wrote.is_empty());
        assert_eq!(shell.vars.scalar("x"), None);
    }

    #[test]
    fn a_function_declares_its_locals_branches_and_returns_here() {
        let mut shell = shell();
        shell.vars.seed("a", Value::Scalar(b"out".to_vec()));
        let definition = b"f() { local a=$1 b; echo \"[$a${b-unset}]\"; \
            case $a in 2) return 7;; esac; if [ $a = 3 ]; then false; return; fi; \
            b=$(echo $((a * 2)); return 4; echo no); echo $? $b; return $((b + 255)); }";
        let (control, host) = drive_calling(
            &mut shell,
            b"f $v; echo \"$? $a ${b-none}\"",
            &[b"1", b"2", b"3"],
            &[(b"f", definition)],
            Vec::new(),
        );
        assert!(host.ran.is_empty());
        assert_eq!(
            wrote(&host),
            b"[1unset]\n4 2\n1 out none\n[2unset]\n7 out none\n[3unset]\n1 out none\n"
        );
        assert_eq!(control.status, Some(0));
        assert!(!shell.vars.in_function());
    }

    #[test]
    fn local_and_return_outside_what_takes_them_run_on_the_host() {
        for line in [&b"local x=1"[..], b"return 3"] {
            let mut shell = shell();
            let (_, host) = drive_for(&mut shell, line, &[b"1"]);
            assert_eq!(host.ran, [(0, false)]);
        }
        for body in [
            &b"return a"[..],
            b"return 1 2",
            b"local IFS=, LINENO=1",
            b"local r=1",
            b"local -i n=1",
            b"local a=(1)",
            b"local",
        ] {
            let mut shell = shell();
            shell.vars.seed("r", Value::Scalar(b"0".to_vec()));
            shell.vars.set_attr("r", Some(READONLY), true);
            let definition = [b"f() { ", body, b"; }"].concat();
            let (_, host) =
                drive_calling(&mut shell, b"f", &[b"1"], &[(b"f", &definition)], vec![]);
            assert_eq!(host.ran, [(0, false)], "{}", String::from_utf8_lossy(body));
        }
    }

    #[test]
    fn arithmetic_in_a_commands_words_runs_here_unless_it_would_assign() {
        let mut shell = shell();
        let (_, host) = drive_for(&mut shell, b"echo $((v * 2)) a$((v+1))b", &[b"1", b"2"]);
        assert!(host.ran.is_empty());
        assert_eq!(wrote(&host), b"2 a2b\n4 a3b\n");
        shell.vars.seed("n", Value::Scalar(b"w=5".to_vec()));
        for line in [
            &b"echo $((v++))"[..],
            b"echo $((n))",
            b"echo $((1/0))",
            b"[ $((w = 1)) = 1 ]",
            b"case $((w = 1)) in 1) ;; esac",
        ] {
            let (_, host) = drive_for(&mut shell, line, &[b"1"]);
            assert_eq!(host.ran, [(0, false)], "{}", String::from_utf8_lossy(line));
            assert!(host.wrote.is_empty());
            assert_eq!(shell.vars.scalar("w"), None);
        }
    }

    #[test]
    fn a_call_whose_body_cannot_run_here_goes_to_the_host_whole() {
        for definition in [
            &b"f() { echo $LINENO; }"[..],
            b"f() { echo ${FUNCNAME[0]}; }",
            b"f() { if true; then g; fi; }",
            b"f() { g; }",
            b"f() ( echo a )",
            b"f() { echo a; } >/dev/null",
            b"f() { echo a; }; g() { :; }",
        ] {
            let mut shell = shell();
            let (_, host) = drive_calling(
                &mut shell,
                b"f a",
                &[b"1"],
                &[(b"f", definition), (b"g", b"g() { :; }")],
                Vec::new(),
            );
            let shown = String::from_utf8_lossy(definition);
            assert_eq!(host.ran, [(0, false)], "{shown}");
            assert!(host.wrote.is_empty(), "{shown}");
        }
    }

    #[test]
    fn a_list_inside_a_loops_test_runs_as_part_of_it() {
        let definitions: [(&[u8], &[u8]); 1] = [(b"f", b"f() { x=1; echo *; }")];
        for line in [
            &b"if g; then h; fi\n:"[..],
            b"case a in a) g ;; esac\n:",
            b"f\n:",
        ] {
            let shown = String::from_utf8_lossy(line);
            let mut shell = shell();
            shell.functions = Arc::new(vec![b"f".to_vec()]);
            let mut host = Script::new(vec![ran(0), ran(1), ran(1)], true);
            host.definitions = definitions
                .iter()
                .map(|(name, source)| (name.to_vec(), source.to_vec()))
                .collect();
            let control = drive_host(&mut shell, line, &mut host).unwrap();
            assert!(!host.ran.is_empty(), "{shown}");
            assert!(host.ran.iter().all(|&(_, test)| test), "{shown}");
            assert!(host.wholes.iter().all(|whole| !whole), "{shown}");
            assert!(matches!(control.status, None | Some(0)), "{shown}");
        }
        let (_, host) = drive_for(&mut shell(), b"if g; then h; fi", &[b"1"]);
        let tests: Vec<bool> = host.ran.iter().map(|&(_, test)| test).collect();
        assert_eq!(tests, [true, false]);
        assert_eq!(host.wholes, [true, true]);
    }

    #[test]
    fn a_construct_inside_leaves_the_pipeline_status_it_found() {
        for (line, pending) in [
            (
                &b"false; case a in b) ;; esac; echo *"[..],
                (0, Some(vec![1])),
            ),
            (b"if false; then :; fi; echo *", (0, Some(vec![1]))),
            (b"case a in b) ;; esac; echo *", (0, None)),
            (b"if true; then false; fi; echo *", (1, Some(vec![1]))),
            (b"false; echo *", (1, Some(vec![1]))),
        ] {
            let (_, host) = drive_for(&mut shell(), line, &[b"1"]);
            let shown = String::from_utf8_lossy(line);
            assert_eq!(host.pending, [Some(pending)], "{shown}");
        }
        // What the host ran last holds its own.
        let (control, host) = drive_for(&mut shell(), b"if true; then g; fi", &[b"1"]);
        assert_eq!(host.pending, [Some((0, Some(vec![0])))]);
        assert_eq!((control.pending, control.status), (None, Some(0)));
    }

    /// The `sed` a host names for `sed EXPRESSION` reading its standard
    /// input, which it reads through requests.
    fn sed(expression: &str) -> FilterStream {
        FilterStream {
            kind: "sed".to_owned(),
            config: format!(r#"{{"pieces":[{{"text":"{expression}"}}]}}"#).into_bytes(),
            requests: true,
        }
    }

    /// The `tr` a host names for `tr FROM TO`, which it is fed.
    fn tr(from: &str, to: &str) -> FilterStream {
        FilterStream {
            kind: "tr".to_owned(),
            config: format!(
                r#"{{"operands":["{from}","{to}"],"delete":false,"squeeze":false,"complement":false,"truncate_set1":false}}"#
            )
            .into_bytes(),
            requests: false,
        }
    }

    /// `drive_for` with a host naming each command's stream in `streams`,
    /// and `pipefail` set as `pipefail` says.
    fn drive_streams(
        shell: &mut Shell,
        line: &[u8],
        values: &[&[u8]],
        streams: Vec<(&[u8], FilterStream)>,
    ) -> (Control, Script) {
        let tree = crate::shell::parse::parse(line);
        let nodes = tree.named_children(0).map(|node| (node, 1)).collect();
        let construct = Construct::For {
            variable: "v".to_owned(),
            head: Vec::new(),
            values: values.iter().map(|value| value.to_vec()).collect(),
            body: 0,
        };
        let mut host = Script::new(Vec::new(), true);
        host.streams = streams
            .into_iter()
            .map(|(name, stream)| (name.to_vec(), stream))
            .collect();
        let mut diagnostics = Vec::new();
        let control = {
            let done = std::pin::pin!(run_construct(
                shell,
                &mut host,
                &tree,
                &mut diagnostics,
                construct,
                vec![Some(nodes)],
            ));
            futures_now(done).unwrap()
        };
        (control, host)
    }

    #[test]
    fn a_pipeline_through_a_stream_runs_here_each_turn() {
        let line = b"echo $v | sed s/1/x/";
        let (control, host) = drive_streams(
            &mut shell(),
            line,
            &[b"1", b"21"],
            vec![(b"sed", sed("s/1/x/"))],
        );
        assert!(host.ran.is_empty());
        assert_eq!(wrote(&host), b"x\n2x\n");
        let words = vec![b"s/1/x/".to_vec()];
        assert_eq!(
            host.streamed,
            [(b"sed".to_vec(), words.clone()), (b"sed".to_vec(), words)]
        );
        assert_eq!(
            (control.pending, control.status),
            (Some(vec![0, 0]), Some(0))
        );
    }

    #[test]
    fn a_stage_the_host_names_no_stream_for_sends_the_pipeline_to_it() {
        let (_, host) = drive_streams(&mut shell(), b"echo $v | sed s/1/x/", &[b"1"], Vec::new());
        assert_eq!(host.ran, [(0, false)]);
        assert!(wrote(&host).is_empty());
    }

    #[test]
    fn a_pipeline_leaves_each_stage_in_pipestatus_and_pipefail_the_last_failure() {
        let line = b"echo $v | sed '$q3' | tr a b";
        let streams = || vec![(&b"sed"[..], sed("$q3")), (b"tr", tr("a", "b"))];
        let (control, host) = drive_streams(&mut shell(), line, &[b"a"], streams());
        assert_eq!(wrote(&host), b"b\n");
        assert_eq!(
            (control.pending, control.status),
            (Some(vec![0, 3, 0]), Some(0))
        );
        let mut failing = shell();
        failing.options.insert("pipefail".to_owned(), true);
        let (control, _) = drive_streams(&mut failing, line, &[b"a"], streams());
        assert_eq!(
            (control.pending, control.status),
            (Some(vec![0, 3, 0]), Some(3))
        );
    }

    #[test]
    fn a_stream_that_asks_for_a_file_sends_the_pipeline_to_the_host() {
        let line = b"echo $v | sed 'r /f'";
        let (_, host) = drive_streams(&mut shell(), line, &[b"a"], vec![(b"sed", sed("r /f"))]);
        assert_eq!(host.ran, [(0, false)]);
        assert!(wrote(&host).is_empty());
    }

    #[test]
    fn no_stage_changes_the_last_word_but_the_last_under_lastpipe() {
        let line = b"echo $v | tr a b | sed s/b/c/";
        let streams = || vec![(&b"tr"[..], tr("a", "b")), (b"sed", sed("s/b/c/"))];
        let mut shell = shell();
        shell.vars.seed("_", Value::Scalar(b"z".to_vec()));
        let (control, host) = drive_streams(&mut shell, line, &[b"a"], streams());
        assert!(host.ran.is_empty());
        assert_eq!(wrote(&host), b"c\n");
        assert_eq!(control.pending, Some(vec![0, 0, 0]));
        assert_eq!(shell.vars.scalar("_"), Some(&b"z"[..]));
        shell.shopts.insert("lastpipe".to_owned(), true);
        drive_streams(&mut shell, line, &[b"a"], streams());
        assert_eq!(shell.vars.scalar("_"), Some(&b"s/b/c/"[..]));
        // Job control runs the last stage in a shell of its own again.
        shell.vars.seed("_", Value::Scalar(b"z".to_vec()));
        shell.options.insert("monitor".to_owned(), true);
        drive_streams(&mut shell, line, &[b"a"], streams());
        assert_eq!(shell.vars.scalar("_"), Some(&b"z"[..]));
    }

    #[test]
    fn each_stage_expands_from_the_status_the_pipeline_found() {
        // The first stage's substitution sets `$?` for that stage alone.
        let line = br#"echo "$(false)$?" | sed "s/^/[$?]/""#;
        let mut shell = shell();
        shell.status = 2;
        let (_, host) = drive_streams(&mut shell, line, &[b"a"], vec![(b"sed", sed("p"))]);
        assert!(host.ran.is_empty());
        assert_eq!(
            host.streamed,
            [(b"sed".to_vec(), vec![b"s/^/[2]/".to_vec()])]
        );
        assert_eq!(wrote(&host), b"1\n1\n");
        // A later stage's own substitution goes to the host.
        let line = br#"echo a | sed "s/$(false)/[$?]/""#;
        let (_, host) = drive_streams(&mut shell, line, &[b"a"], vec![(b"sed", sed("p"))]);
        assert_eq!(host.ran, [(0, false)]);
    }

    #[test]
    fn a_stage_given_more_than_a_statement_holds_sends_the_pipeline_to_the_host() {
        let big = vec![b'a'; FLUSH + 1];
        let line = b"echo $v | tr a b";
        let (_, host) = drive_streams(&mut shell(), line, &[&big], vec![(b"tr", tr("a", "b"))]);
        assert_eq!(host.ran, [(0, false)]);
        assert!(host.streamed.is_empty());
    }

    #[test]
    fn a_stage_that_draws_from_random_by_another_name_sends_the_pipeline_to_the_host() {
        let mut shell = shell();
        shell.vars.seed("n", Value::Scalar(b"RANDOM".to_vec()));
        let before = shell.vars.generator();
        let line = br#": "$((n))" | tr a b"#;
        let (_, host) = drive_streams(&mut shell, line, &[b"a"], vec![(b"tr", tr("a", "b"))]);
        assert_eq!(host.ran, [(0, false)]);
        let after = shell.vars.generator();
        assert_eq!((before.0, before.1), (after.0, after.1));
    }

    #[test]
    fn a_filter_that_works_past_its_steps_sends_the_pipeline_to_the_host() {
        let line = b"echo $v | sed ':a;ba'";
        let (_, host) = drive_streams(&mut shell(), line, &[b"a"], vec![(b"sed", sed(":a;ba"))]);
        assert_eq!(host.ran, [(0, false)]);
        assert!(wrote(&host).is_empty());
    }

    #[test]
    fn a_stream_that_stops_before_the_end_of_its_input_sends_the_pipeline_to_the_host() {
        let (_, host) = drive_streams(
            &mut shell(),
            b"echo $v | sed q",
            &[b"a"],
            vec![(b"sed", sed("q"))],
        );
        assert_eq!(host.ran, [(0, false)]);
        assert!(wrote(&host).is_empty());
    }

    #[test]
    fn a_statement_that_reaches_its_line_or_frame_by_another_name_runs_on_the_host() {
        for (target, definition) in [
            (&b"FUNCNAME"[..], &b"f() { x=1; echo $r; }"[..]),
            (b"BASH_LINENO", b"f() { x=1; y=$r; }"),
            (b"LINENO", b"f() { x=1; y=$((name)); }"),
            (b"LINENO", b"f() { x=1; ((y=name)); }"),
        ] {
            let shown = String::from_utf8_lossy(definition);
            let mut shell = shell();
            shell.vars.seed("r", Value::Scalar(target.to_vec()));
            shell
                .vars
                .set_attr("r", Some(crate::workspace::session::NAMEREF), true);
            shell.vars.seed("name", Value::Scalar(target.to_vec()));
            let (_, host) =
                drive_calling(&mut shell, b"f", &[b"1"], &[(b"f", definition)], Vec::new());
            assert_eq!(host.ran, [(0, false)], "{shown}");
            assert_eq!(shell.vars.scalar("y"), None, "{shown}");
        }
        let mut shell = shell();
        shell.vars.seed("x", Value::Scalar(b"LINENO".to_vec()));
        let (_, host) = drive_for(&mut shell, b"if true; then ((y=x)); fi", &[b"1"]);
        assert_eq!(host.nodes.len(), 1);
        // A loop's own statement knows its line.
        let (_, host) = drive_for(&mut shell, b"((y=x))", &[b"1"]);
        assert!(host.ran.is_empty());
        assert_eq!(shell.vars.scalar("y"), Some(&b"1"[..]));
    }

    #[test]
    fn an_option_a_nested_list_turns_on_sends_the_rest_of_its_list_to_the_host() {
        let mut shell = shell();
        let tree = crate::shell::parse::parse(b"if true; then set -e; fi\nfalse\necho after");
        let nodes = tree.named_children(0).map(|node| (node, 1)).collect();
        let construct = Construct::For {
            variable: "v".to_owned(),
            head: Vec::new(),
            values: vec![b"1".to_vec()],
            body: 0,
        };
        let mut host = Script::new(Vec::new(), true);
        host.sets = vec!["errexit"];
        let mut diagnostics = Vec::new();
        {
            let done = std::pin::pin!(run_construct(
                &mut shell,
                &mut host,
                &tree,
                &mut diagnostics,
                construct,
                vec![Some(nodes)],
            ));
            futures_now(done).unwrap();
        }
        assert_eq!(host.starts, [0, 1]);
        assert_eq!(host.ran.last(), Some(&(0, false)));
        assert!(host.wrote.is_empty());
    }

    #[test]
    fn a_call_the_host_refuses_goes_to_it_whole() {
        let mut shell = shell();
        shell.functions = Arc::new(vec![b"f".to_vec()]);
        let (_, host) = drive_calling(&mut shell, b"f a", &[b"1"], &[], Vec::new());
        assert_eq!(host.called, [(b"f".to_vec(), vec![b"a".to_vec()])]);
        assert_eq!(host.ran, [(0, false)]);
    }

    #[test]
    fn an_if_or_a_case_inside_a_loop_runs_inside_it() {
        let mut shell = shell();
        let (control, host) = drive_for(
            &mut shell,
            b"case $v in 1) echo one;; *) echo other;; esac\n\
              if [ $v = 1 ]; then echo a; elif [ $v = 2 ]; then echo b; fi",
            &[b"1", b"2", b"3"],
        );
        assert!(host.ran.is_empty());
        assert_eq!(wrote(&host), b"one\na\nother\nb\nother\n");
        assert_eq!(control.status, Some(0));
    }

    #[test]
    fn a_case_inside_falls_through_and_tests_on_as_its_terminators_say() {
        let mut shell = shell();
        let (_, host) = drive_for(
            &mut shell,
            b"case $v in 1) echo a;& 2) echo b;; 3) echo c;;& *) echo d;; esac",
            &[b"1", b"3"],
        );
        assert!(host.ran.is_empty());
        assert_eq!(wrote(&host), b"a\nb\nc\nd\n");
    }

    #[test]
    fn a_list_inside_that_cannot_run_here_goes_to_the_host_by_its_nodes() {
        let line = b"case $v in 1) x=1; echo *; y=2;; esac";
        let mut shell = shell();
        let (control, host) = drive_answering(&mut shell, line, &[b"1"], vec![ran(3)]);
        let nodes = vec![
            node_of(line, "command", b"echo *"),
            node_of(line, "variable_assignment", b"y=2"),
        ];
        assert_eq!(host.nodes, [nodes]);
        assert_eq!(shell.vars.scalar("x"), Some(&b"1"[..]));
        assert_eq!(control.status, Some(3));
    }

    #[test]
    fn a_break_the_host_runs_inside_a_case_leaves_the_loop() {
        let mut shell = shell();
        let (control, host) = drive_answering(
            &mut shell,
            b"case $v in 1) break;; esac; echo after",
            &[b"1", b"2"],
            vec![unwound(Unwound::Break(1))],
        );
        assert_eq!(host.ran.len(), 1);
        assert!(host.wrote.is_empty());
        assert_eq!((control.unwound, control.status), (Unwound::None, None));
    }

    #[test]
    fn a_statement_inside_reading_lineno_runs_on_the_host() {
        let line = b"if true; then echo $LINENO; fi";
        let mut shell = shell();
        let (_, host) = drive_for(&mut shell, line, &[b"1"]);
        assert_eq!(
            host.nodes,
            [vec![node_of(line, "command", b"echo $LINENO")]]
        );
    }

    #[test]
    fn a_case_whose_word_substitutes_runs_on_the_host() {
        let mut shell = shell();
        let (_, host) = drive_for(&mut shell, b"case $(d) in *) echo;; esac", &[b"1"]);
        assert_eq!(host.ran, [(0, false)]);
        assert_eq!(host.nodes, [Vec::<usize>::new()]);
    }

    #[test]
    fn an_empty_arm_or_branch_leaves_a_status_of_zero() {
        for line in [
            &b"false; case $v in 1) ;; esac"[..],
            b"false; if false; then :; fi",
        ] {
            let mut shell = shell();
            let (control, host) = drive_for(&mut shell, line, &[b"1"]);
            let shown = String::from_utf8_lossy(line);
            assert!(host.ran.is_empty(), "{shown}");
            assert_eq!(control.status, Some(0), "{shown}");
        }
    }

    fn wrote(host: &Script) -> Vec<u8> {
        host.wrote
            .iter()
            .flat_map(|(bytes, _)| bytes.clone())
            .collect()
    }

    #[test]
    fn a_loop_writing_with_echo_and_printf_runs_inside_it() {
        let mut shell = shell();
        let (control, host) = drive_for(
            &mut shell,
            b"echo $v; printf '<%s>' \"$v\" x; echo -n -E \"$v\"",
            &[b"1", b"2"],
        );
        assert!(host.ran.is_empty());
        assert_eq!(control.status, Some(0));
        assert_eq!(wrote(&host), b"1\n<1><x>12\n<2><x>2");
        assert_eq!(shell.vars.scalar("_"), Some(&b"2"[..]));
    }

    #[test]
    fn colon_true_and_false_answer_with_their_status() {
        let mut shell = shell();
        let (control, host) = drive_for(&mut shell, b":; true x; false", &[b"1"]);
        assert!(host.ran.is_empty() && host.wrote.is_empty());
        assert_eq!(control.status, Some(1));
        assert_eq!(shell.vars.scalar("_"), Some(&b"false"[..]));
    }

    #[test]
    fn a_write_the_builtin_answers_itself_goes_to_the_host() {
        for line in [
            &b"echo -e 'a\\tb'"[..],
            b"printf '%d' x",
            b"printf -v x y",
            b"printf",
            b"printf '%s' \xc3\xa9",
            b"printf '%0100000d' 1",
            b"echo *",
        ] {
            let mut shell = shell();
            let (_, host) = drive_for(&mut shell, line, &[b"1"]);
            assert_eq!(host.ran, [(0, false)], "{}", String::from_utf8_lossy(line));
            assert!(host.wrote.is_empty(), "{}", String::from_utf8_lossy(line));
        }
        let mut shell = shell();
        let (_, host) = drive_for(&mut shell, b"echo -e plain", &[b"1"]);
        assert_eq!(wrote(&host), b"plain\n");
    }

    #[test]
    fn what_a_loop_wrote_goes_out_before_the_host_runs_a_list() {
        let mut shell = shell();
        let (_, host) = drive_for(&mut shell, b"echo a; echo -e '\\t'; echo b", &[b"1", b"2"]);
        let pieces: Vec<(&[u8], usize)> = host
            .wrote
            .iter()
            .map(|(bytes, ran)| (bytes.as_slice(), *ran))
            .collect();
        assert_eq!(pieces, [(&b"a\n"[..], 0), (b"a\n", 1)]);
        assert_eq!(host.starts, [1, 1]);
    }

    #[test]
    fn a_write_after_something_said_goes_to_the_host() {
        let mut shell = shell();
        let tree = crate::shell::parse::parse(b"echo a");
        let mut host = Script::new(Vec::new(), true);
        let mut diagnostics = vec![Diagnostic::Bytes(b"said\n".to_vec())];
        let construct = Construct::For {
            variable: "v".to_owned(),
            head: Vec::new(),
            values: vec![b"1".to_vec()],
            body: 0,
        };
        let nodes = tree.named_children(0).map(|node| (node, 1)).collect();
        {
            let done = std::pin::pin!(run_construct(
                &mut shell,
                &mut host,
                &tree,
                &mut diagnostics,
                construct,
                vec![Some(nodes)],
            ));
            futures_now(done).unwrap();
        }
        assert!(host.wrote.is_empty());
        assert_eq!(host.said, [Diagnostic::Bytes(b"said\n".to_vec())]);
        assert_eq!(host.starts, [0]);
    }

    #[test]
    fn a_test_leaves_its_last_word_in_the_underscore() {
        let mut shell = shell();
        let construct = Construct::For {
            variable: "v".to_owned(),
            head: Vec::new(),
            values: vec![b"1".to_vec()],
            body: 0,
        };
        let (control, starts) = drive_line(&mut shell, b"test $v -eq 1", &[(0, 1)], construct);
        assert!(starts.is_empty());
        assert_eq!(control.status, Some(0));
        assert_eq!(shell.vars.scalar("_"), Some(&b"1"[..]));
    }

    #[test]
    fn a_test_the_host_refuses_goes_to_the_host() {
        let mut shell = shell();
        let construct = Construct::For {
            variable: "v".to_owned(),
            head: Vec::new(),
            values: vec![b"1".to_vec()],
            body: 0,
        };
        let (_, starts, asked) =
            drive_admitting(&mut shell, b"[ $v = 1 ]", &[(0, 1)], construct, false);
        assert_eq!(starts, vec![0]);
        assert_eq!(asked.len(), 1);
        assert_eq!(shell.vars.scalar("_"), None);
    }

    #[test]
    fn a_test_only_the_host_answers_is_asked_nothing_here() {
        for line in [
            &b"[ -f x ]"[..],
            b"[ a -lt 1 ]",
            b"[ 99999999999999999999 -gt 1 ]",
            b"[ $v = * ]",
            b"[ $RANDOM = 1 ]",
            b"[ a ]x",
            b"[ a < b ]",
            b"[ a b c d e ]",
            b"test -v v",
        ] {
            let mut shell = shell();
            let construct = Construct::For {
                variable: "v".to_owned(),
                head: Vec::new(),
                values: vec![b"1".to_vec()],
                body: 0,
            };
            let (_, starts, asked) = drive_admitting(&mut shell, line, &[(0, 1)], construct, true);
            let shown = String::from_utf8_lossy(line);
            assert_eq!(starts, vec![0], "{shown}");
            assert!(asked.is_empty(), "{shown}");
        }
    }

    #[test]
    fn a_test_reads_its_words_by_tests_arity_rules() {
        let cases: [(&[&[u8]], Option<bool>); 26] = [
            (&[], Some(false)),
            (&[b""], Some(false)),
            (&[b"-z"], Some(true)),
            (&[b"!", b""], Some(true)),
            (&[b"-n", b""], Some(false)),
            (&[b"-z", b""], Some(true)),
            (&[b"-e", b"x"], None),
            (&[b"x", b"y"], None),
            (&[b"a", b"=", b"a"], Some(true)),
            (&[b"a", b"!=", b"a"], Some(false)),
            (&[b"010", b"-eq", b"10"], Some(true)),
            (&[b"-5", b"-lt", b"+3"], Some(true)),
            (&[b" 5", b"-lt", b"6"], None),
            (
                &[b"9223372036854775807", b"-gt", b"-9223372036854775808"],
                Some(true),
            ),
            (&[b"9223372036854775808", b"-gt", b"0"], None),
            (&[b"", b"-a", b"x"], Some(false)),
            (&[b"", b"-o", b"x"], Some(true)),
            (&[b"!", b"=", b"x"], Some(false)),
            (&[b"!", b"-z", b""], Some(false)),
            (&[b"(", b"x", b")"], Some(true)),
            (&[b"a", b"<", b"b"], None),
            (&[b"a", b"-nt", b"b"], None),
            (&[b"!", b"1", b"-eq", b"1"], Some(false)),
            (&[b"(", b"-n", b"x", b")"], Some(true)),
            (&[b"a", b"=", b"a", b"x"], None),
            (&[b"a", b"b", b"c", b"d", b"e"], None),
        ];
        for (words, expected) in cases {
            assert_eq!(quick_test(words), expected, "{words:?}");
        }
    }
}
