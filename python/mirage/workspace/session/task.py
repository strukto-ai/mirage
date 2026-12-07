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

import errno
import json
from collections.abc import Callable
from functools import partial
from typing import Any, Protocol

from mirage._rs import Shell, ShellNode, ShellTask
from mirage.context import while_paused
from mirage.io.errors import MemoryExhausted
from mirage.io.yield_budget import task_turn
from mirage.policy.errors import PolicyDenied
from mirage.shell.errors import (
    ArithError,
    BadSubstitution,
    DiscardSignal,
    ExitSignal,
    ReadonlyVariableError,
    UnboundVariable,
)
from mirage.types import FilterStream
from mirage.utils.clock import system_now
from mirage.workspace.session.session import SessionState

# Microseconds in a second, the unit of the clock the shell reads.
MICROS = 1_000_000


class TaskHost(Protocol):
    """What a running shell task asks the host for, on the session whose
    shell the task holds."""

    session: SessionState

    async def substitute(
        self,
        shell: Shell,
        body: str,
        node: ShellNode,
        span: tuple[int, int] | None,
        read: list[str] | None,
    ) -> tuple[bytes, bytes, int]:
        """Run a command substitution's body in the child ``shell``.

        Args:
            shell (Shell): the child shell, a copy of the task's.
            body (str): the line the substitution holds.
            node (ShellNode): the substitution's node.
            span (tuple[int, int] | None): the body's span within the
                node, for a backtick region holding several.
            read (list[str] | None): for ``$(< file)``, the words the
                task's shell expanded the file's name to, glob marks kept;
                any but one is an ambiguous redirect.
        """
        ...

    async def subscript(self, text: str) -> str:
        """Expand a subscript given as text, on the shell the task lent.

        Args:
            text (str): the text between the brackets.
        """
        ...

    async def process(self, shell: Shell, node: ShellNode) -> str:
        """Start a process substitution in ``shell`` and name its pipe.

        Args:
            shell (Shell): the child shell, a copy of the task's.
            node (ShellNode): the process substitution's node.
        """
        ...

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
        """Run a list of statements on the shell the task lent.

        Args:
            index (int): which of the construct's lists.
            test (bool): its status decides a branch, or it runs inside
                a list whose status does.
            whole (bool): what it leaves joins the construct's result
                whole; of a loop's test only what it wrote does.
            start (int): the first statement, those before it having
                run on the shell.
            pending (tuple[int, int | None] | None): what those left, to
                record: ``$?``, and ``PIPESTATUS`` when they set it.
            framed (bool): the construct reads the session, so the host
                frames the shell again once the list has run.
            said (list[str | bytes]): what the construct said since the
                last list, which goes out first.
            nodes (list[ShellNode]): the statements to run in place of
                list ``index``'s, from the first to run, when the list is
                one the construct found inside its own (a ``case`` arm's).
            unread (bytes): what a call the list now runs had read off the
                construct's input, which goes back to it first.

        Returns:
            Its status, the tag and levels of what unwinds, and whether
            ``set -e`` is ending the shell.
        """
        ...

    async def admit(
        self, name: str, words: list[str], node: ShellNode | None
    ) -> tuple[bool, bool]:
        """Whether a command the construct runs itself may run there, on
        the shell the task lent: false runs the statement on the host; and
        whether a policy watches it: an admitted command none watches lets
        every command of its name run unasked until the host runs
        something.

        Args:
            name (str): the command's name.
            words (list[str]): its words, expanded.
            node (ShellNode | None): its statement, None for one of a
                function body the construct runs.
        """
        ...

    async def call(
        self, name: str, words: list[str], node: ShellNode | None
    ) -> tuple[str | None, bool, int]:
        """The definition a call the construct runs itself runs there, on
        the shell the task lent: None runs the statement on the host;
        whether a policy watches it: a definition none watches runs every
        call of its name unasked until the host runs something;
        and the bytes the session holds beside its variables as a call
        counts them under max_env, which the shell checks the call's
        words against.

        Args:
            name (str): the function's name.
            words (list[str]): the call's words, expanded.
            node (ShellNode | None): its statement, None for one in a
                substitution the construct runs.
        """
        ...

    async def stream(
        self, name: str, words: list[str], node: ShellNode | None
    ) -> tuple[FilterStream | None, bool]:
        """The stream a pipeline stage the construct runs itself runs as
        there, on the shell the task lent: None runs the statement on the
        host; and whether a policy watches the command: a stream none
        watches runs every stage of its name and words unasked, while the
        environment it was handed stays, until the host runs something.

        Args:
            name (str): the stage's command name.
            words (list[str]): its words, expanded.
            node (ShellNode | None): its statement, None for one in a
                substitution the construct runs.
        """
        ...

    def read(self) -> bytes | None:
        """Read the next line of the construct's input when all of it has
        arrived, running nothing; None for a ``read`` that waits for it."""
        ...

    async def land(self, stdout: bytes) -> None:
        """Land what the commands the construct ran itself wrote, where
        its statements write, after what they wrote before.

        Args:
            stdout (bytes): what they wrote.
        """
        ...


def fault_error(fault: tuple[Any, ...]) -> BaseException:
    """The exception an operation's stop raises.

    Args:
        fault (tuple[Any, ...]): the tagged tuple mirage-rs ended with.
    """
    error: BaseException
    match fault:
        case ("hidden", name):
            return PolicyDenied(
                errno.EACCES, f"{name}: permission denied", name
            )
        case ("readonly", name, in_subscript):
            return ReadonlyVariableError(name, in_subscript)
        case ("arith", ("arith", reason, expression, token, in_subscript)):
            error = ArithError(reason, expression, token)
            error.in_subscript = in_subscript
            return error
        case ("arith", ("readonly", name, in_subscript)):
            return ReadonlyVariableError(name, in_subscript)
        case ("arith", ("unbound", name)):
            return UnboundVariable(name)
        case ("exit", status, stderr, contained):
            return ExitSignal(status, stderr=stderr, contained_code=contained)
        case ("discard", stderr, contained):
            return DiscardSignal(stderr, contained_code=contained)
        case ("bad", text, fixed):
            error = BadSubstitution(text)
            error.fixed = fixed
            return error
        case ("memory",):
            return MemoryExhausted()
    return RuntimeError(f"shell task stopped: {fault!r}")


async def drive(
    task: ShellTask, host: TaskHost, diagnostics: list[str | bytes]
) -> Any:
    """Run a task to its end, answering what it asks.

    A failure of the host's stops the task and raises once the shell is
    back with its owner; so does the task's own stop. The session's own
    shell is the task's until it ends, so while the host answers, whatever
    reads the session by its id (a policy's view, a call forking it, the
    store's flush) reads a copy as the task left it: the pause's view, or
    a copy of the child shell it hands on. A long list of fields comes in
    slices, the host letting others run between them.

    Args:
        task (ShellTask): the running operation.
        host (TaskHost): what answers it.
        diagnostics (list[str | bytes]): where its warnings go, in order,
            whether it ends or stops.
    """
    try:
        failure: BaseException | None = None
        records = host.session.vars
        shown = told = host.session.visibility
        while (ask := task.step()) is not None:
            if ask[0] == "read":
                task.answer_read(host.read())
                continue
            held = records.shell
            match ask[0]:
                case (
                    "pause"
                    | "land"
                    | "subscript"
                    | "run"
                    | "admit"
                    | "call"
                    | "stream"
                ):
                    records.shell = ask[1]
                case _:
                    records.shell = ask[1].fork()
            failed: Callable[[], None]
            match ask[0]:
                case "subscript":
                    failed = partial(task.answer_subscript, None, ask[1])
                case "run":
                    failed = partial(
                        task.answer_ran, ask[1], 0, "stop", 0, False
                    )
                case "admit":
                    # A host that failed to say stops the construct, as a
                    # failed run does, with the shell back.
                    failed = partial(task.answer_admitted, ask[1], None)
                case "call":
                    failed = partial(
                        task.answer_called, ask[1], None, failed=True
                    )
                case "stream":
                    failed = partial(
                        task.answer_streamed, ask[1], None, failed=True
                    )
                case _:
                    failed = task.answer_failed
            answer: Callable[[], None] = failed
            try:
                match ask:
                    case ("substitute", _, body, node, span, read):
                        try:
                            out, err, status = await host.substitute(
                                ask[1], body, node, span, read
                            )
                        finally:
                            # The child shell ends with its substitution.
                            ask[1].close()
                        # The words after it read the time it ended at
                        # (`"$(sleep 1)$SECONDS"`).
                        answer = partial(
                            task.answer_substituted,
                            out,
                            err,
                            status,
                            clock=int(system_now() * MICROS),
                        )
                    case ("process", _, node):
                        path = await host.process(ask[1], node)
                        answer = partial(
                            task.answer_path, path, host.session.last_bg_job_id
                        )
                    case ("subscript", shell, text):
                        answer = partial(
                            task.answer_subscript,
                            await host.subscript(text),
                            shell,
                        )
                    case (
                        "run",
                        shell,
                        index,
                        test,
                        whole,
                        start,
                        pending,
                        framed,
                        said,
                        nodes,
                        unread,
                    ):
                        answer = partial(
                            task.answer_ran,
                            shell,
                            *await host.run(
                                index,
                                test,
                                whole,
                                start,
                                pending,
                                framed,
                                said,
                                nodes,
                                unread,
                            ),
                        )
                    case ("admit", shell, name, words, node):
                        answer = partial(
                            task.answer_admitted,
                            shell,
                            *await host.admit(name, words, node),
                        )
                    case ("call", shell, name, words, node):
                        answer = partial(
                            task.answer_called,
                            shell,
                            *await host.call(name, words, node),
                        )
                    case ("stream", shell, name, words, node):
                        stream, watched = await host.stream(name, words, node)
                        answer = partial(
                            task.answer_streamed,
                            shell,
                            None
                            if stream is None
                            else (
                                stream.kind,
                                json.dumps(stream.config).encode(),
                                stream.requests,
                            ),
                            watched,
                        )
                    case ("land", _, stdout):
                        await host.land(stdout)
                        answer = task.answer_landed
                    case ("pause", _):
                        await task_turn()
                        await while_paused()
                        # The clock it goes on at, whether a signal's trap
                        # waits for the next statement to end, and what a
                        # profile taken on meanwhile hides, which the copy
                        # lent took and the next statement takes.
                        session = host.session
                        hidden = None
                        if session.visibility is not told:
                            told = session.visibility
                            hidden = session.hidden_vars()
                        answer = partial(
                            task.answer_resumed,
                            int(system_now() * MICROS),
                            bool(session.pending_signals)
                            and not session.signal_trap_running,
                            hidden,
                        )
            except BaseException as exc:
                failure = exc
                answer = failed
            finally:
                records.shell = held
            # The copies the request lent go before the task goes on, so a
            # write it lands shares its records with none and copies nothing.
            del ask
            try:
                answer()
            except BaseException as exc:
                failure = exc
                task.answer_failed()
            finally:
                del answer, failed
        result, said = task.finish()
        # A profile changed while the host answered hid its names on a copy
        # lent meanwhile; the shell, back with its owner, takes them now.
        if host.session.visibility is not shown:
            host.session.hide_vars()
        diagnostics.extend(said)
        if failure is not None:
            raise failure
        if result[0] != "ok":
            raise fault_error(result)
        if not task.more():
            return result[1]
        fields = list(result[1])
        while task.more():
            await task_turn()
            fields.extend(task.slice())
        return fields
    finally:
        # A traceback can outlive this coroutine and be collected by a worker.
        # Release the Rust task on the thread that owns its shell.
        del task
