// Node kinds and field names from tree-sitter-bash 0.25.1, src/node-types.json.
// https://github.com/tree-sitter/tree-sitter-bash
// Licensed under MIT. See licenses/third_party/tree-sitter-bash-parser.txt.
/// Every node kind, named ones first, then the anonymous tokens by their
/// text: tree-sitter-bash 0.25.1's node types (its `node-types.json`)
/// plus `ERROR`. A kind's id is its index here.
pub const KINDS: &[(&str, bool)] = &[
    ("ERROR", true),
    ("ansi_c_string", true),
    ("arithmetic_expansion", true),
    ("array", true),
    ("binary_expression", true),
    ("brace_expression", true),
    ("c_style_for_statement", true),
    ("case_item", true),
    ("case_statement", true),
    ("command", true),
    ("command_name", true),
    ("command_substitution", true),
    ("comment", true),
    ("compound_statement", true),
    ("concatenation", true),
    ("declaration_command", true),
    ("do_group", true),
    ("elif_clause", true),
    ("else_clause", true),
    ("expansion", true),
    ("extglob_pattern", true),
    ("file_descriptor", true),
    ("file_redirect", true),
    ("for_statement", true),
    ("function_definition", true),
    ("heredoc_body", true),
    ("heredoc_content", true),
    ("heredoc_end", true),
    ("heredoc_redirect", true),
    ("heredoc_start", true),
    ("herestring_redirect", true),
    ("if_statement", true),
    ("list", true),
    ("negated_command", true),
    ("number", true),
    ("parenthesized_expression", true),
    ("pipeline", true),
    ("postfix_expression", true),
    ("process_substitution", true),
    ("program", true),
    ("raw_string", true),
    ("redirected_statement", true),
    ("regex", true),
    ("simple_expansion", true),
    ("special_variable_name", true),
    ("string", true),
    ("string_content", true),
    ("subscript", true),
    ("subshell", true),
    ("ternary_expression", true),
    ("test_command", true),
    ("test_operator", true),
    ("timed_statement", true),
    ("translated_string", true),
    ("unary_expression", true),
    ("unset_command", true),
    ("variable_assignment", true),
    ("variable_assignments", true),
    ("variable_name", true),
    ("while_statement", true),
    ("word", true),
    ("!", false),
    ("!=", false),
    ("\"", false),
    ("#", false),
    ("##", false),
    ("$", false),
    ("$(", false),
    ("$((", false),
    ("$[", false),
    ("$`", false),
    ("${", false),
    ("%", false),
    ("%%", false),
    ("%=", false),
    ("&", false),
    ("&&", false),
    ("&=", false),
    ("&>", false),
    ("&>>", false),
    ("(", false),
    ("((", false),
    (")", false),
    ("))", false),
    ("*", false),
    ("**", false),
    ("**=", false),
    ("*=", false),
    ("+", false),
    ("++", false),
    ("+=", false),
    (",", false),
    (",,", false),
    ("-", false),
    ("--", false),
    ("-=", false),
    ("-a", false),
    ("-o", false),
    ("-p", false),
    ("..", false),
    ("/", false),
    ("/#", false),
    ("/%", false),
    ("//", false),
    ("/=", false),
    (":", false),
    (":+", false),
    (":-", false),
    (":=", false),
    (":?", false),
    (";", false),
    (";&", false),
    (";;", false),
    (";;&", false),
    ("<", false),
    ("<&", false),
    ("<&-", false),
    ("<(", false),
    ("<<", false),
    ("<<-", false),
    ("<<<", false),
    ("<<=", false),
    ("<=", false),
    ("<>", false),
    ("=", false),
    ("==", false),
    ("=~", false),
    (">", false),
    (">&", false),
    (">&-", false),
    (">(", false),
    (">=", false),
    (">>", false),
    (">>=", false),
    (">|", false),
    ("?", false),
    ("@", false),
    ("A", false),
    ("E", false),
    ("K", false),
    ("L", false),
    ("P", false),
    ("Q", false),
    ("U", false),
    ("[", false),
    ("[[", false),
    ("]", false),
    ("]]", false),
    ("^", false),
    ("^=", false),
    ("^^", false),
    ("`", false),
    ("``", false),
    ("a", false),
    ("case", false),
    ("declare", false),
    ("do", false),
    ("done", false),
    ("elif", false),
    ("else", false),
    ("esac", false),
    ("export", false),
    ("fi", false),
    ("for", false),
    ("function", false),
    ("if", false),
    ("in", false),
    ("k", false),
    ("local", false),
    ("readonly", false),
    ("select", false),
    ("then", false),
    ("time", false),
    ("typeset", false),
    ("u", false),
    ("unset", false),
    ("unsetenv", false),
    ("until", false),
    ("while", false),
    ("{", false),
    ("|", false),
    ("|&", false),
    ("|=", false),
    ("||", false),
    ("}", false),
    ("~", false),
];

/// Field names; a child's field id is its index here plus one, 0 for none.
pub const FIELDS: &[&str] = &[
    "alternative",
    "argument",
    "body",
    "condition",
    "consequence",
    "descriptor",
    "destination",
    "fallthrough",
    "index",
    "initializer",
    "left",
    "name",
    "operator",
    "redirect",
    "right",
    "termination",
    "update",
    "value",
    "variable",
];

/// A node as the parser builds it, before comments are placed and the
/// tree is laid out.
#[derive(Debug)]
pub(crate) struct Syn {
    pub kind: &'static str,
    pub named: bool,
    pub field: Option<&'static str>,
    pub start: usize,
    pub end: usize,
    pub children: Vec<Syn>,
    /// A token the grammar matches by pattern rather than by its text,
    /// such as a newline ending a statement: it takes up its bytes, so it
    /// widens the nodes around it, but it is no node of the tree.
    pub hidden: bool,
}

/// A long `&&` chain nests as deep as it is long: dropping a node takes
/// its descendants apart one at a time, not by recursion.
impl Drop for Syn {
    fn drop(&mut self) {
        let mut stack = std::mem::take(&mut self.children);
        while let Some(mut node) = stack.pop() {
            stack.append(&mut node.children);
        }
    }
}

impl Syn {
    /// A named leaf.
    pub fn leaf(kind: &'static str, start: usize, end: usize) -> Self {
        Self {
            kind,
            named: true,
            field: None,
            start,
            end,
            children: Vec::new(),
            hidden: false,
        }
    }

    /// An anonymous token, its kind its text.
    pub fn token(kind: &'static str, start: usize, end: usize) -> Self {
        let mut node = Self::leaf(kind, start, end);
        node.named = false;
        node
    }

    /// A token that widens its parent and is no node.
    pub fn hidden(start: usize, end: usize) -> Self {
        let mut node = Self::token("", start, end);
        node.hidden = true;
        node
    }

    /// A named node over its children, spanning them.
    pub fn node(kind: &'static str, children: Vec<Syn>) -> Self {
        let start = children.first().map_or(0, |child| child.start);
        let end = children.last().map_or(0, |child| child.end);
        let mut node = Self::leaf(kind, start, end);
        node.children = children;
        node
    }

    /// A word of `pieces`: none, the one piece, or a concatenation.
    pub fn concat(mut pieces: Vec<Syn>) -> Option<Self> {
        match pieces.len() {
            0 => None,
            1 => pieces.pop(),
            _ => Some(Self::node("concatenation", pieces)),
        }
    }

    /// A named node with no children at `at`.
    pub fn empty(kind: &'static str, at: usize) -> Self {
        Self::leaf(kind, at, at)
    }

    pub fn with_field(mut self, field: &'static str) -> Self {
        self.field = Some(field);
        self
    }

    /// Give every child without a field this one, as a field over a
    /// sequence of the grammar names each node the sequence holds.
    pub fn fielded(children: Vec<Syn>, field: &'static str) -> Vec<Syn> {
        children
            .into_iter()
            .map(|child| {
                if child.field.is_none() && !child.hidden {
                    child.with_field(field)
                } else {
                    child
                }
            })
            .collect()
    }

    pub fn is(&self, kind: &str) -> bool {
        self.kind == kind
    }
}

/// Place each comment in the node whose children it falls between: a
/// node keeps the extras between its children, and those before its
/// first child or after its last belong to its parent. `comments` are in
/// source order.
pub(crate) fn place_comments(root: &mut Syn, comments: &[(usize, usize)]) {
    if comments.is_empty() {
        return;
    }
    let comments = comments
        .iter()
        .map(|&(start, end)| Syn::leaf("comment", start, end))
        .collect();
    let mut stack: Vec<(&mut Syn, Vec<Syn>)> = vec![(root, comments)];
    while let Some((node, comments)) = stack.pop() {
        let mut here = Vec::new();
        let mut down: Vec<(usize, Syn)> = Vec::new();
        for comment in comments {
            let at = comment.start;
            let index = node.children.partition_point(|child| child.start < at);
            let inside = index > 0 && {
                let before = &node.children[index - 1];
                before.end > at
                    && before
                        .children
                        .first()
                        .is_some_and(|child| child.start < at)
                    && before.children.last().is_some_and(|child| child.end > at)
            };
            if inside {
                down.push((index - 1, comment));
            } else {
                here.push(comment);
            }
        }
        // Where each old child lands once this node's comments are in.
        let old = std::mem::take(&mut node.children);
        let mut moved = Vec::with_capacity(old.len());
        let mut here = here.into_iter().peekable();
        for child in old {
            while here
                .peek()
                .is_some_and(|comment| comment.start < child.start)
            {
                node.children.extend(here.next());
            }
            moved.push(node.children.len());
            node.children.push(child);
        }
        node.children.extend(here);
        let mut groups: Vec<(usize, Vec<Syn>)> = Vec::new();
        for (index, comment) in down {
            match groups.last_mut() {
                Some((last, group)) if *last == moved[index] => group.push(comment),
                _ => groups.push((moved[index], vec![comment])),
            }
        }
        let mut children: Vec<Option<&mut Syn>> = node.children.iter_mut().map(Some).collect();
        for (index, group) in groups {
            if let Some(child) = children[index].take() {
                stack.push((child, group));
            }
        }
    }
}

/// A laid-out node: the tree holds its nodes level by level, so a node's
/// children sit next to each other.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Node {
    pub kind: u16,
    /// Field id in its parent, 0 for none.
    pub field: u8,
    pub named: bool,
    pub start: u32,
    pub end: u32,
    pub start_row: u32,
    pub start_column: u32,
    pub end_row: u32,
    pub end_column: u32,
    /// `u32::MAX` for the root.
    pub parent: u32,
    pub first_child: u32,
    pub child_count: u32,
}

/// One line of a refusal: the row of the input bash reports it on, 0 for
/// the first, and its text; `quoted` for the input line bash quotes back
/// after a `syntax error near`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Said {
    pub row: usize,
    pub text: Vec<u8>,
    pub quoted: bool,
}

/// What bash reports of a line it refuses.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Refusal {
    /// Where its first refusal stands in the line as typed.
    pub at: usize,
    /// Its diagnostic lines, the line's own bytes in them as typed.
    pub lines: Vec<Said>,
    /// The status the line is refused with.
    pub status: u8,
    /// The input ended inside a construct or a quote: a reader with more
    /// input reads another line instead.
    pub eof: bool,
}

const UNEXPECTED: &[u8] = b"syntax error near unexpected token `";

impl Refusal {
    /// The refusal as bash prints it: each line led by `head` (`bash: -c: `,
    /// `bash: eval: `, a sourced file's `name: `) and the line it stands
    /// on, the input's first row being line `first`; an unexpected token
    /// named as bash names it under a UTF-8 locale or not (`utf8`).
    pub fn worded(&self, head: &[u8], first: usize, utf8: bool) -> Vec<u8> {
        let mut out = Vec::new();
        for said in &self.lines {
            out.extend_from_slice(head);
            out.extend_from_slice(format!("line {}: ", first + said.row).as_bytes());
            let token = said
                .text
                .strip_prefix(UNEXPECTED)
                .and_then(|rest| rest.strip_suffix(b"'"))
                .filter(|_| !said.quoted);
            if said.quoted {
                out.push(b'`');
                out.extend_from_slice(&said.text);
                out.push(b'\'');
            } else if let Some(token) = token {
                out.extend_from_slice(UNEXPECTED);
                out.extend_from_slice(&named(token, utf8));
                out.push(b'\'');
            } else {
                out.extend_from_slice(&said.text);
            }
            out.push(b'\n');
        }
        out
    }
}

/// A token as bash's reader hands it to a syntax error: each `$'...'` it
/// reads as a word (outside quotes, or in `$( )`, `<( )` or `${ }`) as its
/// value in single quotes, bare in double quotes within a `${ }` that takes
/// no pattern or a `$[ ]`, and as typed in double quotes and backticks;
/// each `$"..."` as `"..."`, and a `\001` before each `\001` and `\177` no
/// backslash escapes. The whole in `$'...'` when it does not show as it is.
fn named(token: &[u8], utf8: bool) -> Vec<u8> {
    let mut out = Vec::with_capacity(token.len());
    let mut scopes = vec![Scope::Words {
        pair: None,
        dq: false,
        quoted: true,
        depth: 0,
    }];
    let mut ends = None;
    let mut at = 0;
    while let (Some(&scope), Some(&byte)) = (scopes.last(), token.get(at)) {
        let next = token.get(at + 1).copied();
        if byte == b'\\' && next.is_some() && !matches!(scope, Scope::Verbatim(b'\'')) {
            out.extend_from_slice(&token[at..at + 2]);
            at += 2;
            continue;
        }
        let dq = match scope {
            Scope::Words { dq, .. } => Some(dq),
            Scope::Double => Some(true),
            Scope::Verbatim(_) => None,
        };
        if let Some(inner) = dq.and_then(|dq| opened(token, at, dq, &mut ends)) {
            out.extend_from_slice(&token[at..at + 2]);
            at += 2;
            scopes.push(inner);
            continue;
        }
        if let Scope::Words { quoted, .. } = scope {
            if byte == b'$' && next == Some(b'\'') {
                if let Some(end) = super::lex::ansi_c_end(token, at) {
                    let value = marked(&crate::shell::escapes::decode_ansi_c(
                        &token[at + 2..end - 1],
                        utf8,
                    ));
                    if quoted {
                        single_quoted(&value, &mut out);
                    } else {
                        out.extend_from_slice(&value);
                    }
                    at = end;
                    continue;
                }
            }
            if byte == b'$' && next == Some(b'"') {
                at += 1;
                continue;
            }
        }
        if matches!(byte, 0x01 | 0x7F) {
            out.push(0x01);
        }
        out.push(byte);
        at += 1;
        match scope {
            Scope::Verbatim(close) if byte == close => {
                scopes.pop();
            }
            Scope::Double if byte == b'"' => {
                scopes.pop();
            }
            Scope::Double | Scope::Words { .. } if byte == b'`' => {
                scopes.push(Scope::Verbatim(byte))
            }
            Scope::Words { .. } if byte == b'\'' => scopes.push(Scope::Verbatim(byte)),
            Scope::Words { .. } if byte == b'"' => scopes.push(Scope::Double),
            Scope::Words {
                pair: Some((open, close)),
                depth,
                ..
            } if byte == open || byte == close => {
                if byte == close && depth == 0 {
                    scopes.pop();
                } else if let Some(Scope::Words { depth, .. }) = scopes.last_mut() {
                    *depth = if byte == open { *depth + 1 } else { *depth - 1 };
                }
            }
            _ => {}
        }
    }
    if crate::workspace::executor::quote::printable(&out, utf8) {
        out
    } else {
        crate::workspace::executor::quote::ansi_c(&out, utf8)
    }
}

/// Where `named` stands in a token: its words, or those of a `$( )`,
/// `${ }` or `$[ ]` whose `pair` opened them and closes at `depth` 0, with
/// each `$'...'` read as its value, in single quotes when `quoted`, and
/// `dq` when they stand in double quotes; double-quoted text; or text kept
/// as typed through the `'` or backtick that closes it.
#[derive(Clone, Copy)]
enum Scope {
    Words {
        pair: Option<(u8, u8)>,
        dq: bool,
        quoted: bool,
        depth: usize,
    },
    Double,
    Verbatim(u8),
}

/// The scope a `$( )`, `<( )`, `${ }` or `$[ ]` opening at `at` reads,
/// inside double quotes or not (`dq`), if one opens there. `ends` holds
/// each `[`'s matching `]`, found once for the token when first asked.
fn opened(token: &[u8], at: usize, dq: bool, ends: &mut Option<Vec<usize>>) -> Option<Scope> {
    let (pair, dq, quoted) = match (token[at], token.get(at + 1).copied()) {
        (b'$', Some(b'(')) => ((b'(', b')'), false, true),
        (b'<' | b'>', Some(b'(')) if !dq => ((b'(', b')'), false, true),
        (b'$', Some(b'{')) => {
            let ends = ends.get_or_insert_with(|| bracket_ends(token));
            ((b'{', b'}'), dq, !dq || takes_pattern(token, at + 2, ends))
        }
        (b'$', Some(b'[')) => ((b'[', b']'), dq, !dq),
        _ => return None,
    };
    Some(Scope::Words {
        pair: Some(pair),
        dq,
        quoted,
        depth: 0,
    })
}

/// Past each `[` in `token`, the offset past the `]` that matches it,
/// brackets counted bare; the token's length for one left open.
fn bracket_ends(token: &[u8]) -> Vec<usize> {
    let mut ends = vec![token.len(); token.len()];
    let mut open = Vec::new();
    for (at, &byte) in token.iter().enumerate() {
        match byte {
            b'[' => open.push(at),
            b']' => {
                if let Some(start) = open.pop() {
                    ends[start] = at + 1;
                }
            }
            _ => {}
        }
    }
    ends
}

/// Whether the `${ }` whose parameter starts at `at` takes a pattern: its
/// operator, past the name and any subscript (`ends` from
/// `bracket_ends`), is `/`, `#`, `%`, `^` or `,`.
fn takes_pattern(token: &[u8], mut at: usize, ends: &[usize]) -> bool {
    let byte = |at: usize| token.get(at).copied();
    if matches!(byte(at), Some(b'!' | b'#')) && byte(at + 1).is_some_and(|b| b != b'}') {
        at += 1;
    }
    let name = token
        .get(at..)
        .unwrap_or_default()
        .iter()
        .take_while(|b| b.is_ascii_alphanumeric() || **b == b'_')
        .count();
    at += name.max(usize::from(
        byte(at).is_some_and(|b| b"@*#?-$!".contains(&b)),
    ));
    if byte(at) == Some(b'[') {
        at = ends[at];
    }
    matches!(byte(at), Some(b'/' | b'#' | b'%' | b'^' | b','))
}

/// `text` with the `\001` bash's reader puts before each `\001` and
/// `\177`.
fn marked(text: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(text.len());
    for &byte in text {
        if matches!(byte, 0x01 | 0x7F) {
            out.push(0x01);
        }
        out.push(byte);
    }
    out
}

/// `value` in single quotes, `'` as `'\''`; a lone `'` as `\'`.
fn single_quoted(value: &[u8], out: &mut Vec<u8>) {
    if value == b"'" {
        out.extend_from_slice(b"\\'");
        return;
    }
    out.push(b'\'');
    for &byte in value {
        if byte == b'\'' {
            out.extend_from_slice(b"'\\''");
        } else {
            out.push(byte);
        }
    }
    out.push(b'\'');
}

/// Positions in the typed input. Unchanged text needs only its length.
#[derive(Debug, Clone)]
pub enum SourceMap {
    Identity(usize),
    Packed(Vec<u32>),
    Wide(Vec<usize>),
}

impl SourceMap {
    pub fn len(&self) -> usize {
        match self {
            Self::Identity(len) => *len,
            Self::Packed(values) => values.len(),
            Self::Wide(values) => values.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn is_identity(&self) -> bool {
        matches!(self, Self::Identity(_))
    }

    pub fn at(&self, index: usize) -> usize {
        match self {
            Self::Identity(len) => {
                assert!(index < *len);
                index
            }
            Self::Packed(values) => values[index] as usize,
            Self::Wide(values) => values[index],
        }
    }

    pub fn iter(&self) -> impl ExactSizeIterator<Item = usize> + '_ {
        (0..self.len()).map(|index| self.at(index))
    }

    #[inline(always)]
    pub(super) fn push(&mut self, value: usize) {
        match self {
            Self::Packed(values) => match u32::try_from(value) {
                Ok(value) => values.push(value),
                Err(_) => {
                    let mut wide: Vec<usize> = std::mem::take(values)
                        .into_iter()
                        .map(|n| n as usize)
                        .collect();
                    wide.push(value);
                    *self = Self::Wide(wide);
                }
            },
            Self::Wide(values) => values.push(value),
            Self::Identity(_) => *self = self.iter().chain(std::iter::once(value)).collect(),
        }
    }

    #[inline]
    pub(super) fn extend(&mut self, values: impl IntoIterator<Item = usize>) {
        for value in values {
            self.push(value);
        }
    }

    pub(super) fn append(&mut self, values: Self) {
        match (self, values) {
            (Self::Packed(to), Self::Packed(from)) => to.extend(from),
            (Self::Wide(to), Self::Wide(from)) => to.extend(from),
            (to, from) => to.extend(from.iter()),
        }
    }

    pub(super) fn remap(self, original: &Self) -> Self {
        if original.is_identity() {
            return self;
        }
        match (self, original) {
            (Self::Packed(mut values), Self::Packed(typed)) => {
                for value in &mut values {
                    *value = typed[*value as usize];
                }
                Self::Packed(values)
            }
            (Self::Wide(mut values), original) => {
                for value in &mut values {
                    *value = original.at(*value);
                }
                Self::Wide(values)
            }
            (places, original) => places.iter().map(|at| original.at(at)).collect(),
        }
    }
}

impl FromIterator<usize> for SourceMap {
    fn from_iter<T: IntoIterator<Item = usize>>(iter: T) -> Self {
        let mut iter = iter.into_iter();
        let mut values = Vec::with_capacity(iter.size_hint().0);
        while let Some(value) = iter.next() {
            match u32::try_from(value) {
                Ok(value) => values.push(value),
                Err(_) => {
                    let mut wide: Vec<usize> = values.into_iter().map(|n| n as usize).collect();
                    wide.push(value);
                    wide.extend(iter);
                    return Self::Wide(wide);
                }
            }
        }
        Self::Packed(values)
    }
}

/// A parsed program.
#[derive(Debug, Clone)]
pub struct Tree {
    /// What the nodes read: the line with its heredoc bodies folded in
    /// and its line continuations dropped.
    pub source: std::sync::Arc<Vec<u8>>,
    pub nodes: Vec<Node>,
    /// What bash reports of the line when it refuses it.
    pub error: Option<Refusal>,
    /// The line as typed.
    pub original: std::sync::Arc<Vec<u8>>,
    /// Where each byte of `source` came from in `original`, then the end.
    pub offsets: SourceMap,
    /// The heredocs folded into `source`, in its order.
    pub heredocs: Vec<Heredoc>,
    /// Each substitution that closes with heredocs opened inside still to
    /// read: its `)` and their `<<`s, in the line as typed.
    pub closes: Vec<(usize, Vec<usize>)>,
    /// The input's last newline is a line continuation's.
    pub continued: bool,
}

impl Tree {
    /// Whether bash's reader takes another line before it runs this input:
    /// it ended inside a construct, a quote or a heredoc's body, or on a
    /// line continuation. A heredoc a substitution closes on (`$(cat
    /// <<E)`) still reads its body from the lines after.
    pub fn reads_on(&self) -> bool {
        self.continued
            || self.error.as_ref().is_some_and(|refusal| refusal.eof)
            || self.heredocs.iter().any(|heredoc| !heredoc.terminated)
    }

    /// The heredoc whose body the input ended in: its delimiter, and
    /// whether a line's leading tabs go before it is compared (`<<-`).
    /// Until a line starting with the delimiter comes, every line is
    /// more of that body, so a reader need not parse the input again.
    pub fn awaited(&self) -> Option<(&[u8], bool)> {
        self.heredocs
            .iter()
            .filter(|heredoc| !heredoc.terminated)
            .min_by_key(|heredoc| heredoc.body_start)
            .map(|heredoc| (heredoc.delimiter.as_slice(), heredoc.dash))
    }
}

/// `KINDS`' names sorted, with their ids.
fn kind_index() -> &'static [(&'static str, u16)] {
    static INDEX: std::sync::OnceLock<Vec<(&'static str, u16)>> = std::sync::OnceLock::new();
    INDEX.get_or_init(|| {
        let mut index: Vec<(&'static str, u16)> = KINDS
            .iter()
            .enumerate()
            .map(|(id, (name, _))| (*name, u16::try_from(id).expect("fewer kinds than u16")))
            .collect();
        index.sort_unstable();
        index
    })
}

fn kind_id(kind: &str) -> u16 {
    let index = kind_index();
    match index.binary_search_by(|(name, _)| (*name).cmp(kind)) {
        Ok(at) => index[at].1,
        Err(_) => panic!("unknown node kind {kind:?}"),
    }
}

/// A field's id: its place in `FIELDS` plus one, as 0 is no field.
pub fn field_id(name: &str) -> Option<u8> {
    FIELDS
        .iter()
        .position(|known| *known == name)
        .and_then(|index| u8::try_from(index + 1).ok())
}

fn drop_hidden(root: &mut Syn) {
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        node.children.retain(|child| !child.hidden);
        stack.extend(node.children.iter_mut());
    }
}

/// Lay a built tree out level by level, with its points.
pub(crate) async fn lay_out(
    source: Vec<u8>,
    mut root: Syn,
    error: Option<Refusal>,
    batch: usize,
) -> Tree {
    drop_hidden(&mut root);
    let lines: Vec<usize> = std::iter::once(0)
        .chain(memchr::memchr_iter(b'\n', &source).map(|at| at + 1))
        .collect();
    let point = |offset: usize| {
        let row = lines.partition_point(|&start| start <= offset) - 1;
        (to_u32(row), to_u32(offset - lines[row]))
    };
    let mut nodes: Vec<Node> = Vec::new();
    let mut queue = std::collections::VecDeque::new();
    queue.push_back((&root, u32::MAX));
    let mut left = batch;
    while let Some((syn, parent)) = queue.pop_front() {
        if left == 0 {
            let mut paused = false;
            std::future::poll_fn(|cx| {
                if paused {
                    return std::task::Poll::Ready(());
                }
                paused = true;
                cx.waker().wake_by_ref();
                std::task::Poll::Pending
            })
            .await;
            left = batch;
        }
        left -= 1;
        let index = to_u32(nodes.len());
        if parent != u32::MAX {
            let slot = &mut nodes[parent as usize];
            if slot.child_count == 0 {
                slot.first_child = index;
            }
            slot.child_count += 1;
        }
        let (start_row, start_column) = point(syn.start);
        let (end_row, end_column) = point(syn.end);
        let kind = kind_id(syn.kind);
        nodes.push(Node {
            kind,
            field: syn.field.map_or(0, |name| {
                field_id(name).unwrap_or_else(|| panic!("unknown field {name:?}"))
            }),
            named: syn.named,
            start: to_u32(syn.start),
            end: to_u32(syn.end),
            start_row,
            start_column,
            end_row,
            end_column,
            parent,
            first_child: 0,
            child_count: 0,
        });
        for child in &syn.children {
            queue.push_back((child, index));
        }
    }
    Tree {
        source: std::sync::Arc::new(source),
        nodes,
        error,
        original: std::sync::Arc::default(),
        offsets: SourceMap::Identity(0),
        heredocs: Vec::new(),
        closes: Vec::new(),
        continued: false,
    }
}

pub(super) fn to_u32(value: usize) -> u32 {
    u32::try_from(value).unwrap_or(u32::MAX)
}

/// A heredoc the line reads, folded into the tree's source as a `<`
/// redirect from a double-quoted word that holds its body.
#[derive(Debug, Clone)]
pub struct Heredoc {
    /// Where its `<` stands in the tree's source.
    pub at: usize,
    /// Where its `<<` stands in the line as typed.
    pub operator: usize,
    /// Where its delimiter word ends in the line as typed.
    pub word_end: usize,
    /// The delimiter word as typed.
    pub word: Vec<u8>,
    pub delimiter: Vec<u8>,
    /// A quoted delimiter: the body is not expanded.
    pub quoted: bool,
    /// `<<-`: its lines lose their leading tabs.
    pub dash: bool,
    /// Where the body starts in the line as typed.
    pub body_start: usize,
    /// Past its delimiter line, or the end of the line as typed.
    pub end: usize,
    /// The body as bash reads it.
    pub body: Vec<u8>,
    /// Whether the delimiter line ended it, not the end of the input.
    pub terminated: bool,
    /// The line bash names the heredoc by when the input ends inside it.
    pub line: usize,
    /// The line bash's reader stands on when the input ends inside it.
    pub eof_line: usize,
    /// Where expanding the body fails, if it does.
    pub deferred: Option<Deferred>,
}

/// Where expanding a heredoc's body fails: bash reads a `$( )` there that
/// does not parse, or a `$( )` or `${` or backtick it leaves open, only as
/// it expands the body.
#[derive(Debug, Clone, Copy)]
pub struct Deferred {
    /// Where in the body the construct opens; the rest is folded in as
    /// text.
    pub at: usize,
    /// The row the body starts on in the line as typed, which bash counts
    /// a substitution's lines in it from.
    pub row: usize,
}
