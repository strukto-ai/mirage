# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
# ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

from collections.abc import Callable
from functools import partial
from typing import Any

from mirage._rs import Shell, ShellNode, ShellTask
from mirage.execution.process.handle import ProcessHandle
from mirage.io import IOResult
from mirage.io.types import ByteSource
from mirage.rs.session import ShellVars
from mirage.shell.bytes import decode_text
from mirage.shell.call_stack import CallStack
from mirage.shell.console import JobConsole
from mirage.shell.constants import PLAIN_WORD, PLAIN_WORD_TYPES
from mirage.shell.literal import LiteralNode
from mirage.shell.parse import parse
from mirage.shell.parse.program import ProgramNode, shell_node
from mirage.shell.types import NodeType as NT
from mirage.shell.types import TSNodeLike
from mirage.types import FilterStream
from mirage.utils.glob_walk import mark_globs
from mirage.workspace.evaluation import EvaluationContext, child_context
from mirage.workspace.executor.statement import record_status
from mirage.workspace.expand.types import ExecuteFn
from mirage.workspace.session import SessionState
from mirage.workspace.session.budget import env_limit
from mirage.workspace.session.state import frame
from mirage.workspace.session.task import drive

# ``${x:=WORD}`` gives the variable WORD, ``${x:-WORD}`` and ``${x:+WORD}``
# are WORD where they use it.
_ASSIGNS = frozenset({":=", "="})
_STANDS_IN = frozenset({":-", "-", ":+", "+"})


async def child_line(
    context: EvaluationContext,
    execute_fn: ExecuteFn,
    text: str,
    node: TSNodeLike,
    call_stack: CallStack | None,
    span: tuple[int, int] | None = None,
    *,
    records: ShellVars | None = None,
    limit: int | None = None,
    read: list[str] | None = None,
    stdin: ByteSource | None = None,
    sink: JobConsole | None = None,
    started: Callable[[ProcessHandle, SessionState], None] | None = None,
) -> IOResult:
    """Run a substitution's line in a child shell.

    The line reaches the executor unwrapped, under the node that named
    it, so the pass places its commands where they were typed rather
    than under a subshell of their own. The child runs on a copy of the
    caller's frames: inside a function it reads the function's ``$1``,
    ``return`` ends it, and so does a ``break`` from a loop the caller is
    in.

    Args:
        context (EvaluationContext): the parent shell's session.
        execute_fn (Callable[..., Any]): the workspace's nested-line
            executor.
        text (str): the line the substitution holds.
        node (Any): the parsed node the substitution stands under.
        call_stack (CallStack | None): the caller's frames.
        span (tuple[int, int] | None): the pair's byte span within the
            node, for a backtick region holding several.
        records (ShellVars | None): the child shell's variables, the
            copy the expansion made where the substitution stood.
        limit (int | None): the most bytes its value may hold, for one
            that goes whole into a variable (``Capture``).
        read (list[str] | None): for ``$(< file)``, the words the
            expanding shell expanded the file's name to, which the read
            uses instead of expanding the line's own a second time.
        stdin (ByteSource | None): the line's stdin: what the shell
            expanding it reads, or its own pipe for ``>(...)``.
        sink (JobConsole | None): where the line writes as it runs.
        started (Callable[[ProcessHandle, SessionState], None] | None):
            called with the child shell's process and session as it
            starts.
    """
    session = context.session
    return await execute_fn(
        text,
        session_id=session.session_id,
        context=context,
        node=node,
        span=span,
        substitution=True,
        records=records,
        limit=limit,
        read=read,
        stdin=stdin,
        sink=sink,
        started=started,
        call_stack=(call_stack or CallStack()).fork(paren=False),
    )


class ExpandHost:
    """What a word's expansion asks of the shell running it: a command
    substitution's line and a process substitution's pipe.

    Args:
        context (EvaluationContext): the evaluation the word is in.
        execute_fn (ExecuteFn): evaluator for nested lines.
        call_stack (CallStack | None): shell call stack.
        word (TSNodeLike | None): the word, whose program the nodes it
            names belong to; None for an operation that names none.
    """

    def __init__(
        self,
        context: EvaluationContext,
        execute_fn: ExecuteFn,
        call_stack: CallStack | None,
        word: TSNodeLike | None,
    ) -> None:
        self.context = context
        self.session = context.session
        self.execute_fn = execute_fn
        self.call_stack = call_stack
        self.program = word.program if isinstance(word, ProgramNode) else None

    async def run(
        self,
        index: int,
        test: bool,
        whole: bool,
        start: int,
        pending: tuple[int, list[int] | None] | None,
        framed: bool,
        said: list[str | bytes],
        nodes: list[ShellNode],
        unread: bytes,
    ) -> tuple[int, str, int, bool]:
        raise RuntimeError(f"no construct holds list {index} (test={test})")

    async def admit(
        self, name: str, words: list[str], node: ShellNode | None
    ) -> tuple[bool, bool]:
        """No construct runs here, so no command runs inside one.

        Args:
            name (str): the command's name.
            words (list[str]): its words, expanded.
            node (ShellNode | None): its statement.
        """
        return False, True

    async def call(
        self, name: str, words: list[str], node: ShellNode | None
    ) -> tuple[str | None, bool, int]:
        """No construct runs here, so no call runs inside one.

        Args:
            name (str): the function's name.
            words (list[str]): the call's words, expanded.
            node (ShellNode | None): its statement.
        """
        return None, True, 0

    async def stream(
        self, name: str, words: list[str], node: ShellNode | None
    ) -> tuple[FilterStream | None, bool]:
        """No construct runs here, so no pipeline runs inside one.

        Args:
            name (str): the stage's command name.
            words (list[str]): its words, expanded.
            node (ShellNode | None): its statement.
        """
        return None, True

    def input(self) -> ByteSource | None:
        """What a substitution in the word reads."""
        return self.context.frame.fd0

    def read(self) -> bytes | None:
        """No construct runs here, so none reads a line."""
        return None

    async def land(self, stdout: bytes) -> None:
        """No construct runs here, so nothing a construct wrote lands.

        Args:
            stdout (bytes): what it wrote.
        """
        raise RuntimeError(f"no construct wrote {len(stdout)} bytes here")

    def _node(self, node: ShellNode) -> TSNodeLike:
        if self.program is None:
            return node
        return self.program.wrap(node)

    def _limit(self, node: ShellNode) -> int | None:
        """The most bytes a substitution's value may hold: max_env where
        it goes whole into a variable (``x=$(...)``, ``x="a$(...)"``,
        ``x=${y:-$(...)}``, ``${x:=$(...)}``), None anywhere else.

        Args:
            node (ShellNode): the substitution.
        """
        above = node.parent
        while above is not None:
            if above.type == NT.EXPANSION:
                operators = {child.type for child in above.children}
                if operators & _ASSIGNS:
                    return env_limit()
                if not operators & _STANDS_IN:
                    return None
            elif above.type not in (NT.STRING, NT.CONCATENATION):
                break
            above = above.parent
        if above is None or above.type != NT.VARIABLE_ASSIGNMENT:
            return None
        return env_limit()

    async def substitute(
        self,
        shell: Shell,
        body: str,
        node: ShellNode,
        span: tuple[int, int] | None,
        read: list[str] | None,
    ) -> tuple[bytes, bytes, int]:
        context = self.context
        io = await child_line(
            context,
            self.execute_fn,
            body,
            self._node(node),
            self.call_stack,
            span,
            records=ShellVars(shell),
            limit=self._limit(node),
            read=read,
            stdin=self.input(),
            started=lambda process, _: context.frame.writers.append(
                (None, process.record.pid)
            ),
        )
        stdout = await io.materialize_stdout()
        stderr = await io.materialize_stderr()
        # An assignment-only statement whose value ran substitutions
        # reports the last one's status as its own, and `$?` reads it in
        # the words that follow (`false; echo $(true) $?` prints 0).
        context.frame.cmdsub_seq += 1
        context.frame.cmdsub_status = io.exit_code
        record_status(context.session, io.exit_code, transparent=True)
        return stdout, stderr, io.exit_code

    async def subscript(self, text: str) -> str:
        return await expand_subscript(
            text, self.context, self.execute_fn, self.call_stack
        )

    async def process(self, shell: Shell, node: ShellNode) -> str:
        context = self.context
        named = self._node(node)
        if context.frame.process_sub is None:
            return decode_text(named.text or b"")
        # The child shell is taken where the word expands, its function's
        # locals included, so the substitution sees the shell as it stood
        # then while the command naming it goes on.
        stdin = self.input()
        child = child_context(context, ShellVars(shell))
        return await context.frame.process_sub(
            named,
            partial(
                child_line,
                child,
                self.execute_fn,
                node=named,
                call_stack=self.call_stack,
                stdin=stdin,
            ),
        )


def _literal(node: LiteralNode) -> str:
    while node.type != "raw_string" and node.children:
        node = node.children[0]  # type: ignore[assignment]
    text = decode_text(node.text)
    return text[1:-1] if node.type == "raw_string" else text


async def expand(
    word: TSNodeLike,
    mode: str,
    context: EvaluationContext,
    execute_fn: ExecuteFn,
    call_stack: CallStack | None = None,
) -> Any:
    """Expand one word on the session's shell, as ``mode`` reads it:
    ``fields`` (argument words, each glob-ready with quoting as marks),
    ``assigned`` (an argument bash reads as an assignment: one word,
    every glob character under its mark), ``text`` (nothing splits),
    ``assignment``, ``pattern`` (runs, each quoted or live), ``regex``
    or ``arith`` (the expression text).

    Args:
        word (TSNodeLike): the word's node.
        mode (str): how the word is read.
        context (EvaluationContext): the evaluation's session and frame.
        execute_fn (ExecuteFn): evaluator for nested lines.
        call_stack (CallStack | None): shell call stack.
    """
    node = shell_node(word)
    if node is None:
        text = _literal(word)  # type: ignore[arg-type]
        if mode in ("fields", "assigned"):
            return [mark_globs(text)]
        return [(text, True)] if mode == "pattern" else text
    session = context.session
    frame(session, call_stack)
    if mode == "fields" and word.type in PLAIN_WORD_TYPES:
        raw = word.text or b""
        if PLAIN_WORD.fullmatch(raw):
            return [raw.decode()]
    host = ExpandHost(context, execute_fn, call_stack, word)
    return await drive(
        session.vars.shell.expand(node, mode), host, context.frame.diagnostics
    )


async def run_on_shell(
    start: Callable[[Shell], ShellTask],
    context: EvaluationContext,
    execute_fn: ExecuteFn,
    call_stack: CallStack | None = None,
) -> Any:
    """Run an operation on the session's shell and answer what it asks.

    Args:
        start (Callable[[Shell], ShellTask]): starts it on the shell.
        context (EvaluationContext): the evaluation's session and frame.
        execute_fn (ExecuteFn): evaluator for nested lines.
        call_stack (CallStack | None): shell call stack.
    """
    session = context.session
    frame(session, call_stack)
    host = ExpandHost(context, execute_fn, call_stack, None)
    return await drive(
        start(session.vars.shell), host, context.frame.diagnostics
    )


async def expand_node(
    ts_node: TSNodeLike,
    context: EvaluationContext,
    execute_fn: ExecuteFn,
    call_stack: CallStack | None = None,
) -> str:
    """Expand a parsed node to the string it stands for, where nothing
    splits: a splat reads as its elements joined (``$@`` on a space,
    ``$*`` on IFS's first character).

    Args:
        ts_node (TSNodeLike): the node to expand.
        context (EvaluationContext): the evaluation's session and frame.
        execute_fn (Callable): evaluator for command substitutions.
        call_stack (CallStack | None): shell call stack.
    """
    return str(await expand(ts_node, "text", context, execute_fn, call_stack))


async def expand_assignment(
    ts_node: TSNodeLike,
    context: EvaluationContext,
    execute_fn: ExecuteFn,
    call_stack: CallStack | None = None,
) -> str:
    """An assignment's value, where nothing splits and a tilde prefix
    expands at its start and after each unquoted ``:``
    (``PATH=/a:~/b``).

    Args:
        ts_node (TSNodeLike): the value's node.
        context (EvaluationContext): the evaluation's session and frame.
        execute_fn (Callable): evaluator for command substitutions.
        call_stack (CallStack | None): shell call stack.
    """
    return str(
        await expand(ts_node, "assignment", context, execute_fn, call_stack)
    )


async def expand_arith(
    ts_node: TSNodeLike,
    context: EvaluationContext,
    execute_fn: ExecuteFn,
    call_stack: CallStack | None,
) -> str:
    """An arithmetic command's expression text: ``$``-expansions
    substitute textually, as bash expands before it evaluates, while bare
    names stay names for the evaluator to read and assign.

    Args:
        ts_node (TSNodeLike): the arithmetic node.
        context (EvaluationContext): the evaluation's session and frame.
        execute_fn (Callable): evaluator for command substitutions.
        call_stack (CallStack | None): shell call stack.
    """
    return str(await expand(ts_node, "arith", context, execute_fn, call_stack))


async def expand_subscript(
    text: str,
    context: EvaluationContext,
    execute_fn: ExecuteFn,
    call_stack: CallStack | None = None,
) -> str:
    """A subscript a builtin was given as text (``unset 'a[$i]'``,
    ``read 'm[$k]'``), expanded as one typed in ``${a[...]}`` is: an
    associative key with its quoting removed, an indexed one the text
    its arithmetic reads. One with no expansion, quote or escape stays
    as typed.

    Args:
        text (str): the text between the brackets.
        context (EvaluationContext): the evaluation's session and frame.
        execute_fn (ExecuteFn): evaluator for command substitutions.
        call_stack (CallStack | None): shell call stack.
    """
    if not any(ch in "$`'\"\\" for ch in text):
        return text
    word = parse("${x[" + text + "]}")
    return str(
        await expand(word, "subscript", context, execute_fn, call_stack)
    )
