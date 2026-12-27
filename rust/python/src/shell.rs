use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::task::Poll;

use pyo3::exceptions::PyValueError;
use pyo3::prelude::*;
use pyo3::types::{PyBytes, PyString};
use streams::shell::parse::{
    FIELDS, Heredoc, KINDS, Node, Options, Parse, SourceMap, Tree, field_id, reread_lines,
};
use streams::shell::printer::{self, LiveMode, SlotWhitespace};

#[pyfunction]
pub fn print_shell_function<'py>(
    py: Python<'py>,
    name: &[u8],
    source: &[u8],
    aliases: Vec<(Vec<u8>, Vec<u8>)>,
) -> PyResult<Bound<'py, PyBytes>> {
    let printed = py
        .detach(|| printer::stored_function(name, source, &aliases, SlotWhitespace::Python))
        .map_err(|error| PyValueError::new_err(error.to_string()))?;
    Ok(PyBytes::new(py, &printed))
}

#[pyfunction]
pub fn print_parsed_function<'py>(
    py: Python<'py>,
    name: &[u8],
    node: &ShellNode,
    aliases: Vec<(Vec<u8>, Vec<u8>)>,
) -> PyResult<Bound<'py, PyBytes>> {
    let printed = py
        .detach(|| {
            printer::parsed_function(
                name,
                &node.tree,
                node.index as usize,
                &aliases,
                SlotWhitespace::Python,
            )
        })
        .map_err(|error| PyValueError::new_err(error.to_string()))?;
    Ok(PyBytes::new(py, &printed))
}

#[pyfunction]
pub fn print_shell_node<'py>(
    py: Python<'py>,
    node: &ShellNode,
    mode: &str,
) -> PyResult<Bound<'py, PyBytes>> {
    let printed = py
        .detach(|| {
            let mode = LiveMode::try_from(mode)?;
            printer::live(
                &node.tree,
                node.index as usize,
                mode,
                SlotWhitespace::Python,
            )
        })
        .map_err(|error| PyValueError::new_err(error.to_string()))?;
    Ok(PyBytes::new(py, &printed))
}

#[pyfunction]
pub fn print_shell_job<'py>(
    py: Python<'py>,
    node: &ShellNode,
) -> PyResult<Vec<Bound<'py, PyBytes>>> {
    let printed = py
        .detach(|| printer::job(&node.tree, node.index as usize, SlotWhitespace::Python))
        .map_err(|error| PyValueError::new_err(error.to_string()))?;
    Ok(printed.iter().map(|text| PyBytes::new(py, text)).collect())
}

/// Gives each tree a number, so node ids differ across trees.
static TREES: AtomicU64 = AtomicU64::new(0);

/// A pending parse owns the input and never borrows a Python buffer.
#[pyclass(module = "mirage._rs", frozen)]
pub struct ShellParse(Mutex<Option<Parse>>);

#[pymethods]
impl ShellParse {
    #[new]
    fn new(source: &[u8], aliases: Vec<String>, extglob: bool) -> Self {
        let options = Options {
            aliases: aliases.into_iter().map(String::into_bytes).collect(),
            extglob,
        };
        Self(Mutex::new(Some(Parse::new(source.to_vec(), options))))
    }

    fn advance(&self, py: Python<'_>) -> PyResult<Option<ShellTree>> {
        py.detach(|| {
            let mut slot = self
                .0
                .try_lock()
                .map_err(|_| pyo3::exceptions::PyRuntimeError::new_err("parse busy"))?;
            let mut parse = slot
                .take()
                .ok_or_else(|| pyo3::exceptions::PyRuntimeError::new_err("parse ended"))?;
            match parse.advance() {
                Poll::Ready(tree) => Ok(Some(ShellTree::from(tree))),
                Poll::Pending => {
                    *slot = Some(parse);
                    Ok(None)
                }
            }
        })
    }
}

/// A parsed shell program.
#[pyclass(module = "mirage._rs", frozen)]
pub struct ShellTree {
    tree: Arc<Tree>,
    serial: u64,
}

impl From<Tree> for ShellTree {
    fn from(tree: Tree) -> Self {
        Self {
            tree: Arc::new(tree),
            serial: TREES.fetch_add(1, Ordering::Relaxed),
        }
    }
}

#[pymethods]
impl ShellTree {
    /// `aliases` are the names the shell expands as aliases: one is a
    /// command where a command starts, never a reserved word. `extglob`
    /// says whether extglob's pattern groups are on.
    #[new]
    #[pyo3(signature = (source, aliases = Vec::new(), extglob = true))]
    fn new(py: Python<'_>, source: &[u8], aliases: Vec<String>, extglob: bool) -> Self {
        let source = source.to_vec();
        let options = Options {
            aliases: aliases.into_iter().map(String::into_bytes).collect(),
            extglob,
        };
        let tree = py.detach(|| streams::shell::parse::parse_with(&source, &options));
        Self::from(tree)
    }

    #[getter]
    fn root_node(&self) -> ShellNode {
        ShellNode {
            tree: Arc::clone(&self.tree),
            serial: self.serial,
            index: 0,
        }
    }

    /// Where in the line as typed bash refuses it, and the status; None
    /// when bash reads the line.
    #[getter]
    fn error(&self) -> Option<(usize, u8)> {
        self.tree
            .error
            .as_ref()
            .map(|refusal| (refusal.at, refusal.status))
    }

    /// Whether bash's reader takes another line before it runs the line:
    /// it ended inside a construct, a quote or a heredoc's body, or on a
    /// line continuation.
    #[getter]
    fn reads_on(&self) -> bool {
        self.tree.reads_on()
    }

    /// The heredoc whose body the line ended in: its delimiter, and whether
    /// a line's leading tabs go before it is compared; None outside one.
    #[getter]
    fn awaits<'py>(&self, py: Python<'py>) -> Option<(Bound<'py, PyBytes>, bool)> {
        self.tree
            .awaited()
            .map(|(delimiter, dash)| (PyBytes::new(py, delimiter), dash))
    }

    /// What the nodes read: the line with its heredoc bodies folded in and
    /// its line continuations dropped.
    #[getter]
    fn source<'py>(&self, py: Python<'py>) -> Bound<'py, PyBytes> {
        PyBytes::new(py, &self.tree.source)
    }
}

/// A heredoc folded into its line as a `<` redirect from a double-quoted
/// word; offsets are in the line as typed.
#[pyclass(module = "mirage._rs", frozen)]
pub struct ShellHeredoc {
    heredoc: Heredoc,
}

#[pymethods]
impl ShellHeredoc {
    #[getter]
    fn word_end(&self) -> usize {
        self.heredoc.word_end
    }

    /// The delimiter word as typed.
    #[getter]
    fn word<'py>(&self, py: Python<'py>) -> Bound<'py, PyBytes> {
        PyBytes::new(py, &self.heredoc.word)
    }

    /// The delimiter as bash reads it, quotes removed.
    #[getter]
    fn delimiter<'py>(&self, py: Python<'py>) -> Bound<'py, PyBytes> {
        PyBytes::new(py, &self.heredoc.delimiter)
    }

    #[getter]
    fn quoted(&self) -> bool {
        self.heredoc.quoted
    }

    /// `<<-`: its lines lose their leading tabs.
    #[getter]
    fn dash(&self) -> bool {
        self.heredoc.dash
    }

    #[getter]
    fn body_start(&self) -> usize {
        self.heredoc.body_start
    }

    #[getter]
    fn end(&self) -> usize {
        self.heredoc.end
    }

    /// The body as bash reads it.
    #[getter]
    fn body<'py>(&self, py: Python<'py>) -> Bound<'py, PyBytes> {
        PyBytes::new(py, &self.heredoc.body)
    }

    #[getter]
    fn terminated(&self) -> bool {
        self.heredoc.terminated
    }

    /// Where its `<` stands in the tree's source.
    #[getter]
    fn at(&self) -> usize {
        self.heredoc.at
    }

    /// Where expanding the body fails, bash reading what opens there only
    /// as it expands the body: the byte offset in `body` and the row the
    /// body starts on in the line as typed; None when it does not.
    #[getter]
    fn deferred(&self) -> Option<(usize, usize)> {
        self.heredoc
            .deferred
            .map(|deferred| (deferred.at, deferred.row))
    }
}

/// One node of a `ShellTree`, read through the tree it keeps alive.
#[pyclass(module = "mirage._rs", frozen)]
pub struct ShellNode {
    pub(crate) tree: Arc<Tree>,
    pub(crate) serial: u64,
    pub(crate) index: u32,
}

impl ShellNode {
    fn node(&self) -> &Node {
        &self.tree.nodes[self.index as usize]
    }

    pub(crate) fn at(&self, index: u32) -> ShellNode {
        ShellNode {
            tree: Arc::clone(&self.tree),
            serial: self.serial,
            index,
        }
    }

    fn sibling(&self, step: i64) -> Option<ShellNode> {
        let parent = self.node().parent;
        if parent == u32::MAX {
            return None;
        }
        let parent = &self.tree.nodes[parent as usize];
        let index = i64::from(self.index) + step;
        let first = i64::from(parent.first_child);
        let last = first + i64::from(parent.child_count);
        (first..last)
            .contains(&index)
            .then(|| self.at(u32::try_from(index).unwrap_or(u32::MAX)))
    }

    fn child_indices(&self) -> std::ops::Range<u32> {
        let node = self.node();
        node.first_child..node.first_child + node.child_count
    }
}

#[pymethods]
impl ShellNode {
    #[getter]
    fn r#type<'py>(&self, py: Python<'py>) -> Bound<'py, PyString> {
        PyString::intern(py, KINDS[usize::from(self.node().kind)].0)
    }

    #[getter]
    fn text<'py>(&self, py: Python<'py>) -> Bound<'py, PyBytes> {
        let node = self.node();
        PyBytes::new(
            py,
            &self.tree.source[node.start as usize..node.end as usize],
        )
    }

    /// Unique among the nodes of every tree this process parsed.
    #[getter]
    fn id(&self) -> u64 {
        (self.serial << 32) | u64::from(self.index)
    }

    #[getter]
    fn start_byte(&self) -> u32 {
        self.node().start
    }

    #[getter]
    fn end_byte(&self) -> u32 {
        self.node().end
    }

    #[getter]
    fn start_point(&self) -> (u32, u32) {
        let node = self.node();
        (node.start_row, node.start_column)
    }

    #[getter]
    fn end_point(&self) -> (u32, u32) {
        let node = self.node();
        (node.end_row, node.end_column)
    }

    #[getter]
    fn children(&self) -> Vec<ShellNode> {
        self.child_indices().map(|index| self.at(index)).collect()
    }

    #[getter]
    fn named_children(&self) -> Vec<ShellNode> {
        self.child_indices()
            .filter(|index| self.tree.nodes[*index as usize].named)
            .map(|index| self.at(index))
            .collect()
    }

    fn child(&self, index: i64) -> Option<ShellNode> {
        let node = self.node();
        let index = u32::try_from(index).ok()?;
        (index < node.child_count).then(|| self.at(node.first_child + index))
    }

    #[getter]
    fn parent(&self) -> Option<ShellNode> {
        let parent = self.node().parent;
        (parent != u32::MAX).then(|| self.at(parent))
    }

    #[getter]
    fn next_sibling(&self) -> Option<ShellNode> {
        self.sibling(1)
    }

    #[getter]
    fn prev_sibling(&self) -> Option<ShellNode> {
        self.sibling(-1)
    }

    #[getter]
    fn is_named(&self) -> bool {
        self.node().named
    }

    /// The heredoc a `file_redirect` was folded from, or None.
    #[getter]
    fn heredoc(&self) -> Option<ShellHeredoc> {
        self.tree
            .heredoc(self.index as usize)
            .map(|heredoc| ShellHeredoc {
                heredoc: heredoc.clone(),
            })
    }

    /// The node's text in the line as typed, the heredoc bodies it holds
    /// included.
    #[getter]
    fn source_text<'py>(&self, py: Python<'py>) -> Bound<'py, PyBytes> {
        PyBytes::new(py, &self.tree.source_text(self.index as usize))
    }

    /// The node's text with the heredoc bodies the line reads after a
    /// substitution in it moved inside it; empty when none is.
    #[getter]
    fn inlined<'py>(&self, py: Python<'py>) -> Bound<'py, PyBytes> {
        PyBytes::new(py, &self.tree.inlined(self.index as usize))
    }

    /// Each node under this one, a `$( )` body bash reads again as it
    /// prints it: its id, the line `$LINENO` numbers it by and the line it
    /// ends on, from 0.
    fn reread_lines(&self) -> Vec<(u64, u32, u32)> {
        reread_lines(&self.tree, self.index as usize)
            .into_iter()
            .map(|(index, line, end)| ((self.serial << 32) | u64::from(index), line, end))
            .collect()
    }

    /// Where each byte of the tree's source came from in the line as
    /// typed, then the end.
    #[getter]
    fn offsets<'py>(&self, py: Python<'py>) -> PyResult<Bound<'py, PyAny>> {
        let builtins = py.import("builtins")?;
        match &self.tree.offsets {
            SourceMap::Identity(len) => builtins.getattr("range")?.call1((*len,)),
            map => {
                let (bytes, format): (Vec<u8>, &str) = match map {
                    SourceMap::Packed(values) => {
                        (values.iter().flat_map(|n| n.to_ne_bytes()).collect(), "I")
                    }
                    SourceMap::Wide(values) => {
                        (values.iter().flat_map(|n| n.to_ne_bytes()).collect(), "N")
                    }
                    SourceMap::Identity(_) => unreachable!(),
                };
                builtins
                    .getattr("memoryview")?
                    .call1((PyBytes::new(py, &bytes),))?
                    .call_method1("cast", (format,))
            }
        }
    }

    /// What bash warns of while it reads the tree's heredocs, each line
    /// led by `head` and its line, the input's first row being `first`;
    /// with `rows`, only those whose `<<` stands on the first `rows` rows.
    #[pyo3(signature = (head, first, rows = None))]
    fn warnings<'py>(
        &self,
        py: Python<'py>,
        head: &[u8],
        first: usize,
        rows: Option<usize>,
    ) -> Bound<'py, PyBytes> {
        PyBytes::new(
            py,
            &self.tree.warnings(head, first, rows.unwrap_or(usize::MAX)),
        )
    }

    /// The tree's refusal, as `ShellTree.error` gives it.
    #[getter]
    fn error(&self) -> Option<(usize, u8)> {
        self.tree
            .error
            .as_ref()
            .map(|refusal| (refusal.at, refusal.status))
    }

    /// The tree's refusal as bash prints it, each line led by `head` and
    /// its line, the input's first row being `first`, under a UTF-8 locale
    /// or not (`utf8`); None when bash reads the line.
    fn refusal<'py>(
        &self,
        py: Python<'py>,
        head: &[u8],
        first: usize,
        utf8: bool,
    ) -> Option<Bound<'py, PyBytes>> {
        self.tree
            .error
            .as_ref()
            .map(|refusal| PyBytes::new(py, &refusal.worded(head, first, utf8)))
    }

    fn child_by_field_name(&self, name: &str) -> Option<ShellNode> {
        let field = field_id(name)?;
        self.child_indices()
            .find(|index| self.tree.nodes[*index as usize].field == field)
            .map(|index| self.at(index))
    }

    fn field_name_for_child(&self, index: u32) -> Option<&'static str> {
        let node = self.node();
        if index >= node.child_count {
            return None;
        }
        let field = self.tree.nodes[(node.first_child + index) as usize].field;
        (field != 0).then(|| FIELDS[usize::from(field) - 1])
    }

    fn __eq__(&self, other: &Bound<'_, PyAny>) -> bool {
        other
            .cast::<ShellNode>()
            .is_ok_and(|other| other.get().id() == self.id())
    }

    fn __hash__(&self) -> u64 {
        self.id()
    }

    fn __repr__(&self) -> String {
        let node = self.node();
        format!(
            "<ShellNode type={} start_byte={} end_byte={}>",
            KINDS[usize::from(node.kind)].0,
            node.start,
            node.end
        )
    }
}
