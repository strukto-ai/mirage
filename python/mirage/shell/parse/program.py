from bisect import bisect_left
from collections.abc import Callable, Sequence
from typing import Any

from mirage._rs import ShellNode
from mirage.shell.bytes import encode_text
from mirage.shell.types import Invocation, TSNodeLike


class ParsedProgram:
    """One parse of a line: its tree, where each of its bytes sits in the
    line as typed, and the references that keep it.

    Each node read has one wrapper, kept until the final explicit
    release, which clears the tree and maps even if stale wrappers
    remain reachable.

    Args:
        original (str): the line as typed.
        root (ShellNode): the parsed tree.
    """

    def __init__(self, original: str, root: ShellNode) -> None:
        self.original = original
        self.offsets: Sequence[int] = root.offsets
        self._nodes: dict[int, ProgramNode] = {}
        self.references = 1
        self._released = False
        self._newlines: list[int] | None = None
        self._text: bytes | None = None
        self.read_rows: dict[int, int] = {}
        self.line_rows: dict[int, int] = {}
        self.invocations: dict[int, tuple[Invocation, ...]] = {}
        self._root: ProgramNode | None = self.wrap(root)

    @property
    def root(self) -> "ProgramNode":
        self.check()
        assert self._root is not None
        return self._root

    @property
    def text(self) -> bytes:
        """The parsed source, read from the tree once: a node's ``text``
        is copied out on every read."""
        self.check()
        if self._text is None:
            assert self._root is not None
            self._text = self._root.text or b""
        return self._text

    def wrap(self, node: TSNodeLike) -> "ProgramNode":
        """The one wrapper of a node of this program, built on its first
        read.

        Args:
            node (TSNodeLike): the parser's node.
        """
        self.check()
        wrapped = self._nodes.get(node.id)
        if wrapped is None:
            wrapped = self._nodes[node.id] = ProgramNode(node, self)
        return wrapped

    def row(self, offset: int) -> int:
        """The row a byte of the line as typed is on: the newlines before
        it, found once per parse.

        Args:
            offset (int): the byte's offset in the line as typed.
        """
        self.check()
        if self._newlines is None:
            text = encode_text(self.original)
            found = []
            at = text.find(b"\n")
            while at != -1:
                found.append(at)
                at = text.find(b"\n", at + 1)
            self._newlines = found
        return bisect_left(self._newlines, offset)

    def check(self) -> None:
        if self.references == 0:
            raise _released()

    def retain(self) -> Callable[[], None]:
        self.check()
        self.references += 1
        released = False

        def release() -> None:
            nonlocal released
            if not released:
                released = True
                self._drop()

        return release

    def release(self) -> None:
        if not self._released:
            self._released = True
            self._drop()

    def _drop(self) -> None:
        self.references -= 1
        if self.references == 0:
            for node in self._nodes.values():
                node._borrowed = None
                node._type = None
                node._parent = None
                node._children = None
                node._named = None
            self._nodes.clear()
            self.original = ""
            self.offsets = ()
            self._newlines = None
            self._text = None
            self.read_rows.clear()
            self.line_rows.clear()
            self.invocations.clear()
            self._root = None


class ProgramNode:
    """A node of a parsed program; every read checks the program is held.

    Its program builds it once (``ParsedProgram.wrap``), and the wrappers
    of its parent and children, and its type, are read once and kept, so
    a walk that comes back to a node pays for none of them again. The
    final release drops what a node kept, so a kept read checks too.

    Args:
        node (TSNodeLike): the node it reads.
        program (ParsedProgram): the program the node belongs to.
    """

    __slots__ = (
        "_borrowed",
        "program",
        "_type",
        "_parent",
        "_children",
        "_named",
        "__weakref__",
    )

    def __init__(self, node: TSNodeLike, program: ParsedProgram) -> None:
        self._borrowed: TSNodeLike | None = node
        self.program = program
        self._type: str | None = None
        self._parent: tuple[ProgramNode | None] | None = None
        self._children: list[ProgramNode] | None = None
        self._named: list[ProgramNode] | None = None

    @property
    def _node(self) -> TSNodeLike:
        node = self._borrowed
        if node is None:
            raise _released()
        return node

    def __getattr__(self, name: str) -> Any:
        return getattr(self._node, name)

    def _wrap(self, node: TSNodeLike | None) -> "ProgramNode | None":
        return None if node is None else self.program.wrap(node)

    @property
    def offsets(self) -> Sequence[int]:
        self.program.check()
        return self.program.offsets

    @property
    def type(self) -> str:
        kind = self._type
        if kind is None:
            kind = self._type = self._node.type
        return kind

    @property
    def text(self) -> bytes | None:
        return self._node.text

    @property
    def start_byte(self) -> int:
        return self._node.start_byte

    @property
    def end_byte(self) -> int:
        return self._node.end_byte

    @property
    def is_named(self) -> bool:
        return self._node.is_named

    @property
    def children(self) -> list["ProgramNode"]:
        kept = self._children
        if kept is None:
            wrap = self.program.wrap
            kept = self._children = [wrap(n) for n in self._node.children]
        return list(kept)

    @property
    def named_children(self) -> list["ProgramNode"]:
        kept = self._named
        if kept is None:
            wrap = self.program.wrap
            kept = self._named = [wrap(n) for n in self._node.named_children]
        return list(kept)

    @property
    def parent(self) -> "ProgramNode | None":
        kept = self._parent
        if kept is None:
            kept = self._parent = (self._wrap(self._node.parent),)
        return kept[0]

    @property
    def next_sibling(self) -> "ProgramNode | None":
        return self._wrap(self._node.next_sibling)

    @property
    def prev_sibling(self) -> "ProgramNode | None":
        return self._wrap(self._node.prev_sibling)

    def child(self, index: int) -> "ProgramNode | None":
        children = self.children
        return children[index] if 0 <= index < len(children) else None

    def child_by_field_name(self, name: str) -> "ProgramNode | None":
        return self._wrap(self._node.child_by_field_name(name))


def _released() -> RuntimeError:
    return RuntimeError("parsed program is released")


def shell_node(node: TSNodeLike) -> ShellNode | None:
    """The parser's own node a node reads, None for a synthetic one.

    Args:
        node (TSNodeLike): a program's node, the parser's, or a literal.
    """
    if isinstance(node, ProgramNode):
        return shell_node(node._node)
    return node if isinstance(node, ShellNode) else None


def retain_programs(nodes: Sequence[TSNodeLike]) -> Callable[[], None]:
    """Retain each program the nodes come from, once; return the release.

    Args:
        nodes (Sequence[TSNodeLike]): nodes, or synthetic wrappers holding
            them, that must outlive their defining line.
    """
    programs: set[ParsedProgram] = set()
    pending = list(nodes)
    while pending:
        node = pending.pop()
        if isinstance(node, ProgramNode):
            programs.add(node.program)
        else:
            pending.extend(getattr(node, "children", ()))
    leases = [program.retain() for program in programs]

    def release() -> None:
        for lease in leases:
            lease()

    return release
