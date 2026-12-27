//! The shell text shown by function listings, traces and job reports.

mod alias;

#[cfg(test)]
mod tests;

use std::borrow::Cow;
use std::collections::TryReserveError;
use std::fmt;
use std::ops::Range;

use self::alias::{Aliases, Guard, Owners};
use super::escapes::{decode_ansi_c, quote_ansi_c, single_quote};
use super::parse::{Heredoc, Tree};
use crate::utils::utf8::{Char, char_at};

#[derive(Clone, Copy)]
pub enum LiveMode {
    Command,
    LoopHead,
    CaseHead,
}

/// Leading whitespace that the host's C-style loop header used to trim.
#[derive(Clone, Copy)]
pub enum SlotWhitespace {
    Python,
    JavaScript,
}

impl TryFrom<&str> for LiveMode {
    type Error = Error;

    fn try_from(value: &str) -> Result<Self, Error> {
        match value {
            "command" => Ok(Self::Command),
            "loop_head" => Ok(Self::LoopHead),
            "case_head" => Ok(Self::CaseHead),
            _ => Err(Error("invalid shell printer mode")),
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Error(&'static str);

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.0)
    }
}

impl std::error::Error for Error {}

impl From<TryReserveError> for Error {
    fn from(_: TryReserveError) -> Self {
        Self("shell printer could not allocate output")
    }
}

/// Print one stored definition, using the aliases from when it was read.
pub fn stored_function(
    name: &[u8],
    source: &[u8],
    aliases: &[(Vec<u8>, Vec<u8>)],
    whitespace: SlotWhitespace,
) -> Result<Vec<u8>, Error> {
    let aliases = Aliases::new(aliases);
    let tree = aliases.parse(source);
    let definition = definition_node(&tree)?;
    let body = tree
        .field(definition, "body")
        .ok_or(Error("function definition has no body"))?;
    if tree.kind(body) == "compound_statement"
        && tree.named_children(body).next().is_none()
        && function_redirects(&tree, definition).next().is_none()
    {
        return Err(Error("function: empty body"));
    }
    let mut printer = Printer::new(Cow::Owned(tree), Some(aliases), whitespace);
    printer.definition(definition, Some(name), 0)?;
    printer.finish()
}

/// Print the definition owning a parsed body node, with the caller's name.
pub fn parsed_function(
    name: &[u8],
    tree: &Tree,
    node: usize,
    aliases: &[(Vec<u8>, Vec<u8>)],
    whitespace: SlotWhitespace,
) -> Result<Vec<u8>, Error> {
    let Some(body) = tree.nodes.get(node) else {
        return Err(Error("invalid shell printer node"));
    };
    let mut parent = body.parent as usize;
    while parent < tree.nodes.len() && tree.kind(parent) != "function_definition" {
        parent = tree.nodes[parent].parent as usize;
    }
    let definition = if parent < tree.nodes.len() {
        parent
    } else {
        node
    };
    let mut printer = Printer::new(Cow::Borrowed(tree), Some(Aliases::new(aliases)), whitespace);
    printer.definition(definition, Some(name), 0)?;
    printer.finish()
}

/// Print a live parser node, a command with the bodies of its heredocs.
pub fn live(
    tree: &Tree,
    node: usize,
    mode: LiveMode,
    whitespace: SlotWhitespace,
) -> Result<Vec<u8>, Error> {
    if node >= tree.nodes.len() {
        return Err(Error("invalid shell printer node"));
    }
    let mut printer = Printer::new(Cow::Borrowed(tree), None, whitespace);
    match mode {
        LiveMode::Command if is_statement(tree.kind(node)) => {
            printer.schedule([Work::Command(node, 0), Work::FlushHeredocs])?;
        }
        LiveMode::LoopHead if tree.kind(node) == "for_statement" => printer.loop_head(node)?,
        LiveMode::CaseHead if tree.kind(node) == "case_statement" => {
            let word = first_named(tree, node)?;
            printer.schedule([Work::Text(b"case "), Work::Word(word), Work::Text(b" in")])?;
        }
        _ => return Err(Error("shell printer mode does not match the node")),
    }
    printer.finish()
}

/// Print a background job as `jobs` names it: the text of each stage of a
/// pipeline, or of the one command it is. The `!` of a pipeline or of a
/// simple command goes unnamed.
pub fn job(tree: &Tree, node: usize, whitespace: SlotWhitespace) -> Result<Vec<Vec<u8>>, Error> {
    if node >= tree.nodes.len() || !is_statement(tree.kind(node)) {
        return Err(Error("invalid shell printer node"));
    }
    job_stages(tree, node)
        .into_iter()
        .map(|stage| {
            let mut printer = Printer::new(Cow::Borrowed(tree), None, whitespace);
            printer.schedule([Work::FlushHeredocs])?;
            if stage.joins_stderr {
                printer.schedule([Work::Text(b" 2>&1")])?;
            }
            printer.redirects(stage.redirects, true)?;
            printer.schedule([Work::Command(stage.node, 0)])?;
            printer.finish()
        })
        .collect()
}

/// One process of a job: its command, the redirects the parse put over the
/// pipeline it ends, and whether a `|&` follows it.
struct Stage {
    node: usize,
    redirects: Vec<usize>,
    joins_stderr: bool,
}

impl Stage {
    fn new(node: usize) -> Self {
        Self {
            node,
            redirects: Vec::new(),
            joins_stderr: false,
        }
    }
}

/// A job's stages in order. A redirect closes over the whole pipeline to its
/// left, so each pipeline's first child may hold the stages before it, or a
/// list the pipeline ends, which is one command.
fn job_stages(tree: &Tree, job: usize) -> Vec<Stage> {
    let mut stages = Vec::new();
    let mut piped = false;
    let mut last = Stage::new(job);
    loop {
        let node = last.node;
        match tree.kind(node) {
            "redirected_statement" => {
                let Some(body) = tree
                    .named_children(node)
                    .next()
                    .filter(|&body| !is_redirect(tree.kind(body)))
                    .filter(|&body| tree.kind(body) != "function_definition")
                else {
                    break;
                };
                let own = tree
                    .named_children(node)
                    .filter(|&child| is_redirect(tree.kind(child)));
                if piped && tree.kind(body) == "list" {
                    return vec![Stage::new(job)];
                }
                last.redirects = own.chain(last.redirects).collect();
                last.node = body;
            }
            "pipeline" => {
                piped = true;
                for child in tree.children(node).rev() {
                    match tree.kind(child) {
                        "|" => last.joins_stderr = false,
                        "|&" => last.joins_stderr = true,
                        _ if tree.nodes[child].named => {
                            last.node = child;
                            stages.push(std::mem::replace(&mut last, Stage::new(child)));
                        }
                        _ => (),
                    }
                }
                let Some(first) = stages.pop() else { break };
                last = first;
            }
            "negated_command" => {
                let mut inner = node;
                while tree.kind(inner) == "negated_command"
                    && let Some(child) = tree.named_children(inner).next()
                {
                    inner = child;
                }
                if inner == node || !(piped || is_simple(tree, inner)) {
                    break;
                }
                last.node = inner;
            }
            _ => break,
        }
    }
    stages.push(last);
    stages.reverse();
    stages
}

/// Whether a statement is a simple command: words, assignments or `[ ]`.
fn is_simple(tree: &Tree, node: usize) -> bool {
    match tree.kind(node) {
        "command"
        | "variable_assignment"
        | "variable_assignments"
        | "declaration_command"
        | "unset_command" => true,
        "test_command" => !tree.text(node).starts_with(b"[["),
        _ => false,
    }
}

fn definition_node(tree: &Tree) -> Result<usize, Error> {
    let error = Error("stored function must contain one definition");
    let mut statements = tree
        .named_children(0)
        .filter(|&node| tree.kind(node) != "comment");
    let mut node = statements.next().ok_or(error)?;
    if statements.next().is_some() {
        return Err(error);
    }
    if tree.kind(node) == "redirected_statement" {
        node = tree.named_children(node).next().ok_or(error)?;
    }
    if tree.kind(node) != "function_definition" {
        return Err(error);
    }
    Ok(node)
}

fn is_statement(kind: &str) -> bool {
    matches!(
        kind,
        "redirected_statement"
            | "command"
            | "pipeline"
            | "list"
            | "negated_command"
            | "timed_statement"
            | "subshell"
            | "test_command"
            | "compound_statement"
            | "if_statement"
            | "while_statement"
            | "until_statement"
            | "for_statement"
            | "c_style_for_statement"
            | "case_statement"
            | "function_definition"
            | "variable_assignment"
            | "variable_assignments"
            | "declaration_command"
            | "unset_command"
    )
}

fn is_redirect(kind: &str) -> bool {
    matches!(
        kind,
        "file_redirect" | "heredoc_redirect" | "herestring_redirect"
    )
}

fn reserved(name: &[u8]) -> bool {
    matches!(
        name,
        b"if"
            | b"then"
            | b"else"
            | b"elif"
            | b"fi"
            | b"for"
            | b"while"
            | b"until"
            | b"do"
            | b"done"
            | b"case"
            | b"esac"
            | b"in"
            | b"function"
            | b"select"
            | b"!"
            | b"{"
            | b"}"
            | b"[["
            | b"]]"
            | b"time"
            | b"coproc"
    )
}

fn first_named(tree: &Tree, node: usize) -> Result<usize, Error> {
    tree.named_children(node)
        .next()
        .ok_or(Error("shell printer node has no named child"))
}

fn function_redirects(tree: &Tree, node: usize) -> impl Iterator<Item = usize> + '_ {
    let parent = tree.nodes[node].parent as usize;
    let outer = (parent < tree.nodes.len()
        && tree.kind(parent) == "redirected_statement"
        && tree.named_children(parent).next() == Some(node))
    .then(|| tree.named_children(parent).skip(1));
    tree.named_children(node)
        .chain(outer.into_iter().flatten())
        .filter(|&child| is_redirect(tree.kind(child)))
}

#[derive(Default)]
struct Context {
    deferred: Vec<u8>,
    in_function: bool,
    in_substitution: bool,
    owners: Owners,
}

struct Printer<'a> {
    trees: Vec<Cow<'a, Tree>>,
    contexts: Vec<Context>,
    aliases: Option<Aliases<'a>>,
    guards: Vec<Guard>,
    work: Vec<Work>,
    output: Vec<u8>,
    whitespace: SlotWhitespace,
}

enum Work {
    Command(usize, usize),
    Word(usize),
    Condition(usize),
    Statements(Vec<usize>, usize, bool),
    EndStatement(Separator),
    PipelineGap(usize),
    Definition(usize, usize),
    Redirect(usize),
    LoopHead(usize),
    Group(Option<usize>, usize),
    CaseItem(usize, usize, usize),
    CaseBody(Vec<usize>, usize),
    EndCaseBody(usize, usize),
    EndAlias(usize),
    EndSubstitution,
    EndDefinition(bool),
    FlushHeredocs,
    AfterOperator,
    Indent(usize),
    Text(&'static [u8]),
    NodeText(usize),
    Source(Range<usize>),
}

#[derive(Default)]
struct Separator {
    indent: usize,
    last: bool,
    background: bool,
    newline: bool,
    trailing: bool,
}

impl<'a> Printer<'a> {
    fn new(tree: Cow<'a, Tree>, aliases: Option<Aliases<'a>>, whitespace: SlotWhitespace) -> Self {
        Self {
            trees: vec![tree],
            contexts: vec![Context {
                in_function: aliases.is_some(),
                ..Context::default()
            }],
            aliases,
            guards: Vec::new(),
            work: Vec::new(),
            output: Vec::new(),
            whitespace,
        }
    }

    fn schedule(
        &mut self,
        actions: impl IntoIterator<Item = Work, IntoIter: DoubleEndedIterator + ExactSizeIterator>,
    ) -> Result<(), Error> {
        let actions = actions.into_iter();
        self.work.try_reserve(actions.len())?;
        self.work.extend(actions.rev());
        Ok(())
    }

    fn finish(mut self) -> Result<Vec<u8>, Error> {
        while let Some(action) = self.work.pop() {
            match action {
                Work::Command(node, indent) => self.command(node, indent)?,
                Work::Word(node) => self.word(node)?,
                Work::Condition(node) => self.condition(node)?,
                Work::Statements(nodes, indent, trailing) => {
                    self.statements(nodes, indent, trailing)?
                }
                Work::EndStatement(separator) => self.end_statement(separator)?,
                Work::PipelineGap(start) => {
                    if self.output.len() != start {
                        let gap = if self.flush_heredocs()? {
                            b"  "
                        } else {
                            b" ".as_slice()
                        };
                        self.write(gap)?;
                    }
                }
                Work::Definition(node, indent) => self.definition(node, None, indent)?,
                Work::Redirect(node) => self.redirect(node)?,
                Work::LoopHead(node) => self.loop_head(node)?,
                Work::Group(group, indent) => self.group(group, indent)?,
                Work::CaseItem(case, item, indent) => self.case_item(case, item, indent)?,
                Work::CaseBody(children, indent) => {
                    let start = self.output.len();
                    self.indent(indent)?;
                    self.schedule([
                        Work::Statements(children, indent, false),
                        Work::EndCaseBody(start, self.output.len()),
                    ])?;
                }
                Work::EndCaseBody(start, body) => {
                    if self.output.len() == body {
                        self.output.truncate(start);
                    }
                }
                Work::EndAlias(guards) => {
                    let context = self.contexts.pop().expect("an alias context");
                    self.trees.pop();
                    self.guards.truncate(guards);
                    let deferred =
                        &mut self.contexts.last_mut().expect("a parent context").deferred;
                    append(deferred, &context.deferred)?;
                }
                Work::EndSubstitution => {
                    self.contexts.pop();
                    self.write(b")")?;
                }
                Work::EndDefinition(outer) => {
                    self.contexts
                        .last_mut()
                        .expect("a render context")
                        .in_function = outer;
                }
                Work::FlushHeredocs => {
                    self.flush_heredocs()?;
                }
                Work::AfterOperator => {
                    if self.flush_heredocs()? {
                        self.write(b" ")?;
                    }
                }
                Work::Indent(depth) => self.indent(depth)?,
                Work::Text(bytes) => self.write(bytes)?,
                Work::NodeText(node) => {
                    let tree = self.trees.last().expect("a tree");
                    append(&mut self.output, tree.text(node))?;
                }
                Work::Source(range) => {
                    let tree = self.trees.last().expect("a tree");
                    without_continuations(&mut self.output, &tree.source[range])?;
                }
            }
        }
        Ok(self.output)
    }

    fn tree(&self) -> &Tree {
        self.trees.last().expect("a tree")
    }

    fn write(&mut self, bytes: &[u8]) -> Result<(), Error> {
        append(&mut self.output, bytes)
    }

    fn indent(&mut self, depth: usize) -> Result<(), Error> {
        let width = depth.saturating_mul(4);
        self.output.try_reserve(width)?;
        self.output.resize(self.output.len() + width, b' ');
        Ok(())
    }

    fn expand_alias(&mut self, node: usize, indent: usize) -> Result<bool, Error> {
        let context = self.contexts.last().expect("a render context");
        let Some(aliases) = self.aliases.as_ref().filter(|_| context.in_function) else {
            return Ok(false);
        };
        let guards = self.guards.len();
        let Some((tree, owners)) = aliases.expand(
            self.trees.last().expect("a tree"),
            node,
            &context.owners,
            &mut self.guards,
        )?
        else {
            return Ok(false);
        };
        let children = tree.children(0).collect();
        self.trees.try_reserve(1)?;
        self.contexts.try_reserve(1)?;
        self.trees.push(Cow::Owned(tree));
        self.contexts.push(Context {
            in_function: true,
            owners,
            ..Context::default()
        });
        self.schedule([
            Work::Statements(children, indent, false),
            Work::EndAlias(guards),
        ])?;
        Ok(true)
    }

    fn definition(&mut self, node: usize, name: Option<&[u8]>, indent: usize) -> Result<(), Error> {
        let tree = self.trees.last().expect("a tree");
        let nested = name.is_none();
        let name = match name {
            Some(name) => name,
            None => tree.text(first_named(tree, node)?),
        };
        if nested || reserved(name) {
            append(&mut self.output, b"function ")?;
        }
        append(&mut self.output, name)?;
        self.write(b" () \n")?;
        self.indent(indent)?;
        self.write(b"{ \n")?;
        self.indent(indent + 1)?;
        let tree = self.tree();
        let body = tree.field(node, "body").map(|body| {
            if tree.kind(body) == "compound_statement" {
                Work::Statements(tree.children(body).collect(), indent + 1, false)
            } else {
                Work::Command(body, indent + 1)
            }
        });
        let redirects: Vec<_> = function_redirects(tree, node).collect();
        let context = self.contexts.last_mut().expect("a render context");
        let outer = std::mem::replace(&mut context.in_function, true);
        self.schedule([Work::EndDefinition(outer)])?;
        if indent == 0 {
            self.schedule([Work::FlushHeredocs])?;
        }
        self.redirects(redirects, true)?;
        self.schedule([Work::Text(b"\n"), Work::Indent(indent), Work::Text(b"}")])?;
        self.schedule(body)
    }

    fn statements(
        &mut self,
        nodes: Vec<usize>,
        indent: usize,
        trailing: bool,
    ) -> Result<(), Error> {
        let tree = self.tree();
        let mut parts = Vec::<(usize, bool)>::new();
        for node in nodes {
            match tree.kind(node) {
                "&" => {
                    if let Some((_, background)) = parts.last_mut() {
                        *background = true;
                    }
                }
                "comment" => (),
                _ if tree.nodes[node].named => parts.push((node, false)),
                _ => (),
            }
        }
        let mut next = None;
        for (node, background) in parts.into_iter().rev() {
            let tree = self.tree();
            let separator = Separator {
                indent,
                last: next.is_none(),
                background,
                newline: next.is_some_and(|right| newline_between(tree, node, right)),
                trailing,
            };
            self.schedule([Work::Command(node, indent), Work::EndStatement(separator)])?;
            next = Some(node);
        }
        Ok(())
    }

    /// End a statement as its context lays them out: one to a line inside a
    /// function, and elsewhere all on one, though a substitution keeps the
    /// newlines typed. The body of a heredoc stands for the `;`.
    fn end_statement(&mut self, sep: Separator) -> Result<(), Error> {
        if sep.background {
            self.write(b" &")?;
        }
        let heredoc = self.flush_heredocs()?;
        let context = self.contexts.last().expect("a render context");
        let in_function = context.in_function;
        let newline = in_function || (context.in_substitution && sep.newline);
        if sep.last {
            let ends = sep.trailing && !heredoc && !sep.background;
            return self.write(if ends { b";" } else { b"" });
        }
        if sep.background {
            return self.write(if heredoc { b"  " } else { b" " });
        }
        if !newline {
            return self.write(if heredoc { b" " } else { b"; " });
        }
        if in_function && !heredoc {
            self.write(b";")?;
        }
        self.write(b"\n")?;
        self.indent(sep.indent)
    }

    fn flush_heredocs(&mut self) -> Result<bool, Error> {
        let deferred = &mut self.contexts.last_mut().expect("a render context").deferred;
        if deferred.is_empty() {
            return Ok(false);
        }
        append(&mut self.output, b"\n")?;
        append(&mut self.output, deferred)?;
        deferred.clear();
        Ok(true)
    }

    fn command(&mut self, node: usize, indent: usize) -> Result<(), Error> {
        let tree = self.tree();
        let kind = tree.kind(node);
        match kind {
            "redirected_statement" => {
                let body = first_named(tree, node)?;
                let only_redirects = is_redirect(tree.kind(body));
                if tree.kind(body) == "function_definition" {
                    return self.schedule([Work::Definition(body, indent)]);
                }
                let redirects: Vec<_> = tree
                    .named_children(node)
                    .filter(|&child| is_redirect(tree.kind(child)))
                    .collect();
                self.redirects(redirects, !only_redirects)?;
                if !only_redirects {
                    self.schedule([Work::Command(body, indent)])?;
                }
                Ok(())
            }
            "command" => {
                if self.expand_alias(node, indent)? {
                    Ok(())
                } else {
                    self.simple_command(node, false)
                }
            }
            "pipeline" => {
                let children = tree.children(node);
                let start = self.output.len();
                for child in children.rev() {
                    let tree = self.tree();
                    match tree.kind(child) {
                        "|" => self.schedule([Work::Text(b" |")])?,
                        "|&" => self.schedule([Work::Text(b" 2>&1 |")])?,
                        _ if tree.nodes[child].named => {
                            self.schedule([
                                Work::PipelineGap(start),
                                Work::Command(child, indent),
                            ])?;
                        }
                        _ => (),
                    }
                }
                Ok(())
            }
            "list" => {
                let (left, right) = {
                    let mut named = tree.named_children(node);
                    let left = named
                        .next()
                        .ok_or(Error("shell list has no left operand"))?;
                    let right = named
                        .next()
                        .ok_or(Error("shell list has no right operand"))?;
                    (left, right)
                };
                let operator = tree
                    .children(node)
                    .find(|&child| !tree.nodes[child].named)
                    .map_or("&&", |op| tree.kind(op));
                self.schedule([
                    Work::Command(left, indent),
                    Work::Text(b" "),
                    Work::Text(operator.as_bytes()),
                    Work::Text(b" "),
                    Work::AfterOperator,
                    Work::Command(right, indent),
                ])
            }
            "negated_command" | "timed_statement" => self.prefixed(node, indent),
            "subshell" => self.schedule([
                Work::Text(b"( "),
                Work::Statements(tree.children(node).collect(), indent, false),
                Work::Text(b" )"),
            ]),
            "test_command" if tree.text(node).starts_with(b"[[") => {
                let expression = first_named(tree, node)?;
                self.schedule([
                    Work::Text(b"[[ "),
                    Work::Condition(expression),
                    Work::Text(b" ]]"),
                ])
            }
            "compound_statement" => {
                if tree
                    .children(node)
                    .next()
                    .is_some_and(|child| tree.kind(child) == "((")
                {
                    return self.schedule([Work::Source(tree.span(node))]);
                }
                if !self.contexts.last().expect("a render context").in_function {
                    return self.schedule([
                        Work::Text(b"{ "),
                        Work::Statements(tree.children(node).collect(), indent, true),
                        Work::Text(b" }"),
                    ]);
                }
                self.schedule([
                    Work::Text(b"{ \n"),
                    Work::Indent(indent + 1),
                    Work::Statements(tree.children(node).collect(), indent + 1, false),
                    Work::Text(b"\n"),
                    Work::Indent(indent),
                    Work::Text(b"}"),
                ])
            }
            "if_statement" => self.if_statement(node, indent),
            "while_statement" | "until_statement" => self.while_statement(node, indent),
            "for_statement" => {
                let group = loop_group(tree, node);
                self.schedule([
                    Work::LoopHead(node),
                    Work::Text(b";\n"),
                    Work::Indent(indent),
                    Work::Text(b"do"),
                    Work::Group(group, indent),
                ])
            }
            "c_style_for_statement" => self.arithmetic_loop(node, indent),
            "case_statement" => {
                let word = first_named(tree, node)?;
                let items: Vec<_> = tree
                    .named_children(node)
                    .filter(|&child| tree.kind(child) == "case_item")
                    .collect();
                self.schedule([Work::Indent(indent), Work::Text(b"esac")])?;
                for item in items.into_iter().rev() {
                    self.schedule([Work::CaseItem(node, item, indent + 1)])?;
                }
                self.schedule([
                    Work::Text(b"case "),
                    Work::Word(word),
                    Work::Text(b" in \n"),
                ])
            }
            "function_definition" => self.schedule([Work::Definition(node, indent)]),
            "variable_assignments" | "declaration_command" | "unset_command" => {
                self.simple_command(node, true)
            }
            _ if is_redirect(kind) => self.schedule([Work::Redirect(node)]),
            _ => self.schedule([Work::Word(node)]),
        }
    }

    fn simple_command(&mut self, node: usize, with_keyword: bool) -> Result<(), Error> {
        let tree = self.tree();
        let (redirects, words): (Vec<_>, Vec<_>) = tree
            .named_children(node)
            .partition(|&child| is_redirect(tree.kind(child)));
        let keyword = with_keyword
            .then(|| tree.children(node).find(|&child| !tree.nodes[child].named))
            .flatten();
        let has_words = !words.is_empty();
        self.redirects(redirects, true)?;
        self.words(words, b" ")?;
        if let Some(keyword) = keyword {
            if has_words {
                self.schedule([Work::Text(b" ")])?;
            }
            self.schedule([Work::NodeText(keyword)])?;
        }
        Ok(())
    }

    fn words(&mut self, words: Vec<usize>, separator: &'static [u8]) -> Result<(), Error> {
        for (index, word) in words.into_iter().enumerate().rev() {
            self.schedule([Work::Word(word)])?;
            if index > 0 {
                self.schedule([Work::Text(separator)])?;
            }
        }
        Ok(())
    }

    fn prefixed(&mut self, node: usize, indent: usize) -> Result<(), Error> {
        let tree = self.tree();
        let mut inner = Some(node);
        let mut timed = false;
        let mut portable = false;
        let mut negated = false;
        while let Some(child) = inner {
            match tree.kind(child) {
                "timed_statement" => {
                    timed = true;
                    portable |= tree.children(child).any(|part| tree.kind(part) == "-p");
                }
                "negated_command" => negated = !negated,
                _ => break,
            }
            inner = tree.named_children(child).next();
        }
        if timed {
            self.write(if portable { b"time -p " } else { b"time " })?;
        }
        if negated {
            self.write(b"! ")?;
        }
        self.schedule(inner.map(|child| Work::Command(child, indent)))
    }

    fn condition(&mut self, node: usize) -> Result<(), Error> {
        let tree = self.tree();
        let children = tree.children(node);
        match tree.kind(node) {
            "binary_expression" if children.len() == 3 => {
                let left = children.start;
                let op = left + 1;
                let right = left + 2;
                let (lhs, rhs) = if matches!(tree.text(op), b"&&" | b"||") {
                    (Work::Condition(left), Work::Condition(right))
                } else {
                    (Work::Word(left), Work::Word(right))
                };
                return self.schedule([
                    lhs,
                    Work::Text(b" "),
                    Work::NodeText(op),
                    Work::Text(b" "),
                    rhs,
                ]);
            }
            "unary_expression" => {
                if let Some(operand) = tree.named_children(node).last() {
                    let operator = children.start;
                    if tree.text(operator) != b"!" {
                        return self.schedule([
                            Work::NodeText(operator),
                            Work::Text(b" "),
                            Work::Word(operand),
                        ]);
                    }
                    if tree.span(operator).end < tree.span(operand).start {
                        return self.schedule([Work::Text(b"! "), Work::Condition(operand)]);
                    }
                }
            }
            "parenthesized_expression" => {
                let inner = tree.named_children(node).next();
                if let Some(inner) = inner {
                    return self.schedule([
                        Work::Text(b"( "),
                        Work::Condition(inner),
                        Work::Text(b" )"),
                    ]);
                }
            }
            _ => (),
        }
        self.schedule([Work::Text(b"-n "), Work::Word(node)])
    }

    fn if_statement(&mut self, node: usize, indent: usize) -> Result<(), Error> {
        let tree = self.tree();
        let mut initial = Branch::default();
        let mut branches = Vec::new();
        let mut otherwise = None;
        let mut in_body = false;
        for child in tree.children(node) {
            match tree.kind(child) {
                "if" => (),
                "then" => in_body = true,
                "elif_clause" => {
                    let mut branch = Branch::default();
                    let mut in_body = false;
                    for part in tree.children(child) {
                        match tree.kind(part) {
                            "elif" => (),
                            "then" => in_body = true,
                            _ => branch.add(part, in_body),
                        }
                    }
                    branches.push(branch);
                }
                "else_clause" => {
                    otherwise = Some(
                        tree.children(child)
                            .filter(|&part| tree.kind(part) != "else")
                            .collect(),
                    );
                }
                "fi" => (),
                _ => initial.add(child, in_body),
            }
        }
        let count = branches.len();
        self.schedule([Work::Indent(indent), Work::Text(b"fi")])?;
        for level in indent + 1..=indent + count {
            self.schedule([Work::Indent(level), Work::Text(b"fi;\n")])?;
        }
        if let Some(otherwise) = otherwise {
            let level = indent + count;
            self.schedule([
                Work::Indent(level),
                Work::Text(b"else\n"),
                Work::Indent(level + 1),
                Work::Statements(otherwise, level + 1, true),
                Work::Text(b"\n"),
            ])?;
        }
        for (index, branch) in branches.into_iter().enumerate().rev() {
            let level = indent + index;
            self.branch(branch, level + 1)?;
            self.schedule([
                Work::Indent(level),
                Work::Text(b"else\n"),
                Work::Indent(level + 1),
            ])?;
        }
        self.branch(initial, indent)
    }

    fn branch(&mut self, branch: Branch, indent: usize) -> Result<(), Error> {
        self.schedule([
            Work::Text(b"if "),
            Work::Statements(branch.condition, indent, true),
            Work::Text(b" then\n"),
            Work::Indent(indent + 1),
            Work::Statements(branch.body, indent + 1, true),
            Work::Text(b"\n"),
        ])
    }

    fn while_statement(&mut self, node: usize, indent: usize) -> Result<(), Error> {
        let tree = self.tree();
        let head = tree
            .children(node)
            .next()
            .map_or("while", |part| tree.kind(part));
        let group = tree
            .children(node)
            .find(|&part| tree.kind(part) == "do_group");
        let condition = tree
            .children(node)
            .filter(|&part| !matches!(tree.kind(part), "while" | "until" | "do_group"))
            .collect();
        self.schedule([
            Work::Text(head.as_bytes()),
            Work::Text(b" "),
            Work::Statements(condition, indent, true),
            Work::Text(b" do"),
            Work::Group(group, indent),
        ])
    }

    fn group(&mut self, group: Option<usize>, indent: usize) -> Result<(), Error> {
        let tree = self.tree();
        let body = group
            .into_iter()
            .flat_map(|group| tree.children(group))
            .filter(|&child| !matches!(tree.kind(child), "do" | "done" | "{" | "}"))
            .collect();
        self.schedule([
            Work::Text(b"\n"),
            Work::Indent(indent + 1),
            Work::Statements(body, indent + 1, true),
            Work::Text(b"\n"),
            Work::Indent(indent),
            Work::Text(b"done"),
        ])
    }

    fn loop_head(&mut self, node: usize) -> Result<(), Error> {
        let tree = self.trees.last().expect("a tree");
        let variable = first_named(tree, node)?;
        let head = tree
            .children(node)
            .next()
            .map_or("for", |child| tree.kind(child));
        append(&mut self.output, head.as_bytes())?;
        append(&mut self.output, b" ")?;
        append(&mut self.output, tree.text(variable))?;
        append(&mut self.output, b" in ")?;
        if !tree.children(node).any(|child| tree.kind(child) == "in") {
            return self.write(b"\"$@\"");
        }
        let values = tree
            .named_children(node)
            .skip(1)
            .filter(|&child| {
                !matches!(
                    tree.kind(child),
                    "do_group" | "compound_statement" | "comment"
                )
            })
            .collect();
        self.words(values, b" ")
    }

    fn arithmetic_loop(&mut self, node: usize, indent: usize) -> Result<(), Error> {
        let tree = self.trees.last().expect("a tree");
        let group = loop_group(tree, node);
        let mut begin = None;
        let mut first = true;
        append(&mut self.output, b"for ((")?;
        for child in tree.children(node) {
            let kind = tree.kind(child);
            if !matches!(kind, "((" | ";" | "))") || (begin.is_none() && kind != "((") {
                continue;
            }
            if let Some(start) = begin {
                if !first {
                    append(&mut self.output, b"; ")?;
                }
                let slot = trim_start(&tree.source[start..tree.span(child).start], self.whitespace);
                append(&mut self.output, if slot.is_empty() { b"1" } else { slot })?;
                first = false;
            }
            if kind == "))" {
                break;
            }
            begin = Some(tree.span(child).end);
        }
        self.schedule([
            Work::Text(b"))\n"),
            Work::Indent(indent),
            Work::Text(b"do"),
            Work::Group(group, indent),
        ])
    }

    fn case_item(&mut self, case: usize, item: usize, indent: usize) -> Result<(), Error> {
        let tree = self.tree();
        let mut patterns = Vec::new();
        let mut body = Vec::new();
        let mut in_body = false;
        let mut terminator = b";;".as_slice();
        for child in tree.children(item) {
            match tree.kind(child) {
                ";;" if tree.source.get(tree.span(child).end) == Some(&b'&')
                    && tree.span(child).end < tree.span(case).end =>
                {
                    terminator = b";;&";
                }
                kind @ (";;" | ";&" | ";;&") => terminator = kind.as_bytes(),
                ")" => in_body = true,
                _ if tree.nodes[child].named => {
                    if in_body {
                        body.push(child);
                    } else {
                        patterns.push(child);
                    }
                }
                _ => (),
            }
        }
        self.schedule([
            Work::Text(b")\n"),
            Work::CaseBody(body, indent + 1),
            Work::Text(b"\n"),
            Work::Indent(indent),
            Work::Text(terminator),
            Work::Text(b"\n"),
        ])?;
        self.words(patterns, b" | ")?;
        self.schedule([Work::Indent(indent)])
    }

    fn redirects(&mut self, redirects: Vec<usize>, first_space: bool) -> Result<(), Error> {
        for (index, redirect) in redirects.into_iter().enumerate().rev() {
            self.schedule([Work::Redirect(redirect)])?;
            if index > 0 || first_space {
                self.schedule([Work::Text(b" ")])?;
            }
        }
        Ok(())
    }

    fn redirect(&mut self, node: usize) -> Result<(), Error> {
        let tree = self.trees.last().expect("a tree");
        let fd = tree
            .children(node)
            .find(|&child| tree.kind(child) == "file_descriptor")
            .map(|child| tree.text(child))
            .unwrap_or_default();
        if let Some(document) = tree.heredoc(node) {
            let deferred = &mut self.contexts.last_mut().expect("a render context").deferred;
            return heredoc(&mut self.output, deferred, fd, document);
        }
        let operator = tree
            .children(node)
            .find(|&child| !tree.nodes[child].named && !matches!(tree.kind(child), "(" | ")"))
            .map(|child| tree.text(child))
            .unwrap_or_default();
        let target = tree
            .named_children(node)
            .find(|&child| tree.kind(child) != "file_descriptor");
        let text = skip_bytes(tree.text(node), u8::is_ascii_digit);
        if text.starts_with(b"<<<") {
            append(&mut self.output, fd)?;
            append(&mut self.output, b"<<< ")?;
        } else if matches!(operator, b">&" | b"<&" | b">&-" | b"<&-") {
            let default = if operator[0] == b'>' { b"1" } else { b"0" };
            let fd = if fd.is_empty() { default } else { fd };
            // A word (`>&$log`) goes without the default descriptor, which a
            // number and a `-` are printed with.
            let word = target.is_some_and(|child| {
                let text = tree.text(child);
                !text
                    .strip_suffix(b"-")
                    .unwrap_or(text)
                    .iter()
                    .all(u8::is_ascii_digit)
            });
            if !word || fd != default {
                append(&mut self.output, fd)?;
            }
            let closes = operator.ends_with(b"-");
            append(&mut self.output, if closes { b">&-" } else { operator })?;
        } else if operator == b"<>" {
            append(&mut self.output, if fd.is_empty() { b"0" } else { fd })?;
            append(&mut self.output, b"<> ")?;
        } else {
            if !matches!(operator, b"&>" | b"&>>") && !fd.is_empty() {
                let value = skip_bytes(fd, |byte| *byte == b'0');
                let implied = if operator == b"<" {
                    value.is_empty()
                } else {
                    value == b"1"
                };
                if !implied {
                    append(&mut self.output, fd)?;
                }
            }
            append(&mut self.output, operator)?;
            append(&mut self.output, b" ")?;
        }
        self.schedule(target.map(Work::Word))
    }

    fn word(&mut self, node: usize) -> Result<(), Error> {
        let tree = self.trees.last().expect("a tree");
        let text = tree.text(node);
        match tree.kind(node) {
            "ansi_c_string" => {
                let body = text
                    .strip_prefix(b"$'")
                    .and_then(|text| text.strip_suffix(b"'"))
                    .unwrap_or_default();
                let value = decode_ansi_c(body, true);
                if value == b"'" && bare_apostrophe(tree, node) {
                    append(&mut self.output, &value)?;
                } else {
                    reserve_quotes(&mut self.output, &value)?;
                    quote_ansi_c(&value, &mut self.output);
                }
            }
            "translated_string" => append(&mut self.output, text.get(1..).unwrap_or_default())?,
            "command_substitution" | "process_substitution" if !text.starts_with(b"`") => {
                let children = tree.children(node).collect();
                append(&mut self.output, &text[..2])?;
                let first = tree.named_children(node).next();
                if first.is_some_and(|child| tree.text(child).starts_with(b"(")) {
                    append(&mut self.output, b" ")?;
                }
                self.contexts.try_reserve(1)?;
                self.contexts.push(Context {
                    in_substitution: true,
                    ..Context::default()
                });
                self.schedule([Work::Statements(children, 0, false), Work::EndSubstitution])?;
            }
            _ => {
                let children = tree.children(node);
                if children.is_empty() {
                    return without_continuations(&mut self.output, text);
                }
                let mut end = tree.span(node).end;
                let start = tree.span(node).start;
                for child in children.rev() {
                    let range = self.tree().span(child);
                    if range.end < end {
                        self.schedule([Work::Source(range.end..end)])?;
                    }
                    self.schedule([Work::Word(child)])?;
                    end = range.start;
                }
                if start < end {
                    self.schedule([Work::Source(start..end)])?;
                }
            }
        }
        Ok(())
    }
}

#[derive(Default)]
struct Branch {
    condition: Vec<usize>,
    body: Vec<usize>,
}

impl Branch {
    fn add(&mut self, node: usize, in_body: bool) {
        if in_body {
            self.body.push(node);
        } else {
            self.condition.push(node);
        }
    }
}

fn loop_group(tree: &Tree, node: usize) -> Option<usize> {
    tree.children(node)
        .find(|&child| matches!(tree.kind(child), "do_group" | "compound_statement"))
}

/// Within a double-quoted parameter word, the quote already protects the
/// apostrophe. A substitution's commands start a new quoting context.
fn bare_apostrophe(tree: &Tree, node: usize) -> bool {
    let mut at = tree.nodes[node].parent;
    let mut bare = None;
    while at != u32::MAX {
        let index = at as usize;
        match tree.kind(index) {
            "string" => return bare == Some(true),
            "command_substitution" | "process_substitution" => return false,
            "expansion" if bare.is_none() => {
                let operator = tree.field(index, "operator").map(|op| tree.text(op));
                let pattern = operator
                    .and_then(|op| op.first())
                    .is_some_and(|byte| matches!(*byte, b'/' | b'#' | b'%' | b'^' | b','));
                bare = Some(!pattern);
            }
            "arithmetic_expansion" if bare.is_none() => {
                bare = Some(tree.text(index).starts_with(b"$["));
            }
            _ => (),
        }
        at = tree.nodes[index].parent;
    }
    false
}

fn newline_between(tree: &Tree, left: usize, right: usize) -> bool {
    let between = tree.source.get(tree.span(left).end..tree.span(right).start);
    tree.nodes[left].parent != u32::MAX
        && between.is_some_and(|text| text.contains(&b'\n') && !text.contains(&b';'))
}

fn heredoc(
    out: &mut Vec<u8>,
    deferred: &mut Vec<u8>,
    fd: &[u8],
    document: &Heredoc,
) -> Result<(), Error> {
    append(deferred, &document.body)?;
    append(deferred, &document.delimiter)?;
    append(deferred, b"\n")?;
    if fd.iter().any(|byte| *byte != b'0') {
        append(out, fd)?;
    }
    append(out, if document.dash { b"<<-" } else { b"<<" })?;
    if document.quoted {
        reserve_quotes(out, &document.delimiter)?;
        single_quote(&document.delimiter, out);
    } else {
        append(out, &document.word)?;
    }
    Ok(())
}

fn reserve_quotes(out: &mut Vec<u8>, value: &[u8]) -> Result<(), Error> {
    let quotes = memchr::memchr_iter(b'\'', value).count();
    out.try_reserve(
        value
            .len()
            .saturating_add(quotes.saturating_mul(3))
            .saturating_add(2),
    )?;
    Ok(())
}

fn append(out: &mut Vec<u8>, bytes: &[u8]) -> Result<(), Error> {
    out.try_reserve(bytes.len())?;
    out.extend_from_slice(bytes);
    Ok(())
}

fn trim_start(mut text: &[u8], whitespace: SlotWhitespace) -> &[u8] {
    while !text.is_empty() {
        let Char::Whole(width, value) = char_at(text) else {
            break;
        };
        let unicode_blank = char::from_u32(value).is_some_and(char::is_whitespace);
        let trims = match whitespace {
            SlotWhitespace::Python => unicode_blank || matches!(value, 0x1C..=0x1F),
            SlotWhitespace::JavaScript => (unicode_blank && value != 0x85) || value == 0xFEFF,
        };
        if !trims {
            break;
        }
        text = &text[width..];
    }
    text
}

fn skip_bytes(text: &[u8], mut predicate: impl FnMut(&u8) -> bool) -> &[u8] {
    let start = text
        .iter()
        .position(|byte| !predicate(byte))
        .unwrap_or(text.len());
    &text[start..]
}

fn without_continuations(out: &mut Vec<u8>, mut bytes: &[u8]) -> Result<(), Error> {
    while let Some(at) = memchr::memmem::find(bytes, b"\\\n") {
        append(out, &bytes[..at])?;
        bytes = skip_bytes(&bytes[at + 2..], |byte| matches!(byte, b' ' | b'\t'));
    }
    append(out, bytes)
}
