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

import copy
import functools
import logging
import posixpath
import shlex
from collections.abc import Awaitable, Callable, Mapping
from contextvars import ContextVar
from typing import (
    Any,
    Concatenate,
    Literal,
    ParamSpec,
    Protocol,
    TypeGuard,
    TypeVar,
)

from mirage.context import strongest_under_session
from mirage.errors.types import StaleWriteError
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import run_with_memory
from mirage.io.types import IOResult
from mirage.observe.trace import operation_span, tool_span
from mirage.policy.decisions import Decisions
from mirage.policy.match import closed, runs
from mirage.runtime.types import CodeControl, CodeMode, CodeRuntime
from mirage.shell.errors import TooManyMatches
from mirage.shell.join import shell_join
from mirage.types import MOUNT_MODE_RANK, JsonValue, MountMode
from mirage.utils.activity import Activity
from mirage.utils.clock import Clock
from mirage.utils.hidden import path_visible
from mirage.utils.path import gnu_dirname
from mirage.workspace.agent.constants import (
    DEFAULT_READ_LIMIT,
    INTERPRETERS,
    READ_BYTES,
)
from mirage.workspace.agent.descriptions import (
    CODE_WAIT_DESCRIPTION,
    CODE_WAIT_INPUT,
    SHELL_DESCRIPTION,
    budget_description,
    code_execute_description,
    code_execute_input,
)
from mirage.workspace.agent.file_version import FileVersionTracker
from mirage.workspace.agent.held import held_lines
from mirage.workspace.agent.io_text import (
    decode,
    error_text,
    io_to_str,
    replace_text,
)
from mirage.workspace.agent.types import CodeTool, MCPTool, ToolResult
from mirage.workspace.code_mode.config import CodeModeLimits
from mirage.workspace.code_mode.execution import CodeCells, Observation
from mirage.workspace.code_mode.input import checked_number, parse_source
from mirage.workspace.files import Files, path_mode, reader_of
from mirage.workspace.mount.constants import DEV_PREFIX
from mirage.workspace.mount.mount import MountEntry
from mirage.workspace.session.session import SessionState
from mirage.workspace.shell_execution import ShellExecution
from mirage.workspace.tools.catalog import ToolEntry, search_tools, sources
from mirage.workspace.tools.constants import (
    SEARCH_LIMIT,
    TOOL_NAMES,
)
from mirage.workspace.tools.functions import (
    ToolFunction,
    invoke_function,
    mcp_text,
    tool_attributes,
    tool_input,
    tool_output,
)
from mirage.workspace.tools.types import (
    CLIInvocation,
    ToolMatch,
    ToolSourceSummary,
)

logger = logging.getLogger(__name__)

_code_input_count = ContextVar[int | None](
    "mirage_code_input_count", default=None
)

P = ParamSpec("P")
R = TypeVar("R")

# The edit tool's fields for one edit, which its list form replaces.
_ONE_EDIT = frozenset({"path", "old_string", "new_string", "replace_all"})


class SessionLike(Protocol):
    """What a tool table acts through: one session's entry points
    (``Session``)."""

    @property
    def session_id(self) -> str: ...

    @property
    def _record_clock(self) -> Clock: ...

    @property
    def state(self) -> SessionState: ...

    @property
    def decisions(self) -> Decisions: ...

    @property
    def vfs(self) -> Files: ...

    def mounts(self) -> list[MountEntry]: ...

    @property
    def code_mode(self) -> CodeMode: ...

    @property
    def code_mode_limits(self) -> CodeModeLimits: ...

    def code_runtimes(self) -> tuple[CodeRuntime, ...]: ...

    def _tool_catalog(self) -> list[ToolEntry]: ...

    async def _cli_shell(
        self, line: str, call: CLIInvocation | None = None
    ) -> IOResult: ...

    async def _call_structured(
        self, function: ToolFunction, arguments: Mapping[str, JsonValue]
    ) -> dict[str, JsonValue]: ...

    def _bound_mcp(self, name: str) -> ToolFunction | None: ...

    def _bound_tools(
        self, target: Literal["code", "mcp", "codex"]
    ) -> Mapping[str, ToolFunction]: ...

    def code_machine(self, runtime: CodeRuntime) -> str: ...

    @property
    def _code_cells(self) -> CodeCells: ...

    async def _code_shell(
        self, command: str, machine: str, control: CodeControl
    ) -> ShellExecution: ...

    async def shell(
        self, command: str, *, machine: str | None = None
    ) -> IOResult: ...

    async def glob(self, pattern: str) -> list[str]: ...

    async def _loaded(self) -> None: ...

    async def _reads(self) -> FileVersionTracker: ...


def same_operation(
    fn: ToolFunction | None, owner: Activity | None, words: tuple[str, ...]
) -> TypeGuard[ToolFunction]:
    return fn is not None and fn.owner is owner and fn.words == words


def _code_result(result: Observation) -> ToolResult:
    return ToolResult(result.text, result.is_error, cell_id=result.cell_id)


def _error_result(text: str) -> ToolResult:
    return ToolResult(text, is_error=True)


def _io_result(io: IOResult) -> ToolResult:
    return ToolResult(io_to_str(io), io.exit_code != 0)


def batch_result(
    done: list[tuple[str, str, Exception | None]],
) -> ToolResult:
    """A write or edit call's answer: a line per file, what was done to
    it or why it was not written, and a failure when any file was not.
    A call of one file answers its line alone, or its failure.

    Args:
        done (list[tuple[str, str, Exception | None]]): each file's line
            when written, its path, and why it was not written, None
            when it was.
    """
    if len(done) == 1:
        line, _, failure = done[0]
        if failure is not None:
            return _error_result(error_text(failure))
        return ToolResult(line)
    lines = [
        line
        if failure is None
        else f"Not written: {path} ({error_text(failure).removeprefix('Error: ')})"
        for line, path, failure in done
    ]
    return ToolResult(
        "".join(f"{line}\n" for line in lines),
        any(failure is not None for _, _, failure in done),
    )


def number_lines(
    text: str, offset: int, limit: int, *, skipped: int = 0
) -> str:
    """Render a slice of a file the way the read tool reports it.

    Splits on newlines only. `str.splitlines` would also break on
    \\v, \\f, \\x1c-\\x1e, \\x85 and the Unicode separators, which
    would number a file containing any of them differently from the
    TypeScript tool.

    Args:
        text (str): The decoded file content.
        offset (int): First line to show, zero-based.
        limit (int): Maximum number of lines to show.
        skipped (int): Lines already discarded from the stream.

    Returns:
        str: The numbered lines, joined.
    """
    if not text:
        lines: list[str] = []
    else:
        parts = text.split("\n")
        lines = [part + "\n" for part in parts[:-1]]
        if parts[-1]:
            lines.append(parts[-1])
    sliced = lines[offset : offset + limit]
    return "".join(
        f"{i + skipped + offset + 1:>6}\t{line}"
        for i, line in enumerate(sliced)
    )


async def ensure_parents(vfs: Files, path: str) -> None:
    """Create the directories a new file needs, parents first.

    Args:
        vfs (Files): ``ws.vfs`` to create them through.
        path (str): Virtual path of the file about to be written.
    """
    parent = gnu_dirname(path)
    if parent in ("/", "", "."):
        return
    if await vfs.exists(parent):
        return
    await ensure_parents(vfs, parent)
    try:
        await vfs.mkdir(parent)
    except OSError:
        if not await vfs.exists(parent):
            raise


async def missing(vfs: Files, path: str) -> bool:
    """Whether a path a read just failed on is absent, which picks the
    failure's wording.

    A probe the workspace refuses means the path is there: a hidden one
    answers absent, never refused. A probe that fails for any other
    filesystem reason, or runs out of memory, proves nothing either way.
    In both cases the read's own error stands rather than the probe's.

    Args:
        vfs (Files): ``ws.vfs`` the read went through.
        path (str): Virtual path of the failed read.
    """
    try:
        return not await vfs.exists(path)
    except (OSError, MemoryExhausted) as exc:
        logger.debug("exists probe failed for %s: %s", path, exc)
        return False


def writes(session: SessionState, mounts: list[MountEntry]) -> bool:
    """Whether a session may write anywhere: a mount it can see whose
    mode, narrowed by the profile or opened by a show entry below it,
    reaches write. ``/dev`` is left out: its null sink takes a write
    from anyone and stores nothing.

    Args:
        session (SessionState): the session.
        mounts (list[MountEntry]): the workspace's mounts.
    """
    return any(
        mount.prefix != DEV_PREFIX
        and path_visible(session.visibility, mount.prefix)
        and MOUNT_MODE_RANK[
            strongest_under_session(session, mount.prefix, mount.mode)
        ]
        >= MOUNT_MODE_RANK[MountMode.WRITE]
        for mount in mounts
    )


async def operation_result(
    clock: Clock,
    name: Literal["tool.call", "code.execute"],
    attributes: Mapping[str, str | int | bool],
    run: Callable[[], Awaitable[ToolResult]],
    arguments: Mapping[str, Any] | None = None,
) -> ToolResult:
    """Count a tool's returned error as a failure even without an exception.

    Args:
        clock (Clock): the workspace clock for recording durations.
        name (str): fixed trace operation.
        attributes (Mapping[str, str | int | bool]): metadata for the span.
        run (Callable): the session's tool invocation.
        arguments (Mapping[str, Any] | None): original named input, when available.
    """
    with tool_span(clock, name, attributes) as (span, fail):
        if arguments is not None:
            tool_input(span, arguments)
        result = await run()
        if result.is_error:
            fail()
        tool_output(span, result.text)
        return result


def builtin(
    method: Callable[
        Concatenate["MirageToolOperations", P], Awaitable[ToolResult]
    ],
) -> Callable[Concatenate["MirageToolOperations", P], Awaitable[ToolResult]]:
    """Trace the method shared by direct and named calls to a builtin.

    Args:
        method (Callable): the tool method, including its batch form.
    """
    name = method.__name__.removeprefix("batch_")

    @functools.wraps(method)
    async def call(
        self: "MirageToolOperations", *args: P.args, **kwargs: P.kwargs
    ) -> ToolResult:
        return await self._trace_builtin(
            name, lambda: method(self, *args, **kwargs)
        )

    return call


def one_call(
    method: Callable[Concatenate["MirageToolOperations", P], Awaitable[R]],
) -> Callable[Concatenate["MirageToolOperations", P], Awaitable[R]]:
    """A file tool's call as the unit an op-level answer covers
    (``Decisions.within_call``): an approval for a path runs every op
    the call makes on it, and the call's end spends it.

    Args:
        method (Callable): the tool method.
    """

    @functools.wraps(method)
    async def call(
        self: "MirageToolOperations", *args: P.args, **kwargs: P.kwargs
    ) -> R:
        session = self._session
        return await session.decisions.within_call(
            session.session_id, lambda _: method(self, *args, **kwargs)
        )

    return call


class MirageToolOperations:
    """The agent tools for one session, independent of any agent
    framework.

    ``session.tools`` is the session's own table. Every guarded table of
    a session shares the session's read history, so a read through one
    guards a write through another. Build one directly only to turn the
    guard off.

    Args:
        session (SessionLike): The session the tools act as, with its cwd,
            environment and mount grants.
        stale_write_protection (bool): False lets an agent overwrite a
            file that changed since it read it.
    """

    def __init__(
        self, session: SessionLike, stale_write_protection: bool = True
    ) -> None:
        self._session = session
        self._code_progress: Callable[[str], None] | None = None
        self._own = (
            None
            if stale_write_protection
            else FileVersionTracker(session.vfs, False)
        )

    @property
    def shell_description(self) -> str:
        """What ``shell`` tells the model. A host that runs its lines
        another way, each in a shell of its own for instance, says so
        here."""
        return SHELL_DESCRIPTION

    def names(self) -> tuple[str, ...]:
        """The tools this session can use, in the order the entry points list
        them.

        Read off the session's profile, so no entry point offers a tool every
        call of which would be refused: ``shell`` needs a command no
        top-level tree closes (``closed``), ``ls`` and ``grep`` run those commands and
        need them, and ``write`` and ``edit`` need somewhere the session
        may write. ``read`` and ``glob`` are always offered; what they
        cannot reach answers as the error it is. ``code_execute`` needs
        a sandbox the workspace runs a program on
        (``Workspace.code_runtimes``: Monty, QuickJS) whose command the
        session may run.

        A session not loaded yet (a stored one before its first call) is
        offered every tool the workspace can run, since its profile is not
        known here; the policies still judge each call, and ``offered``
        loads it first.

        Returns:
            tuple[str, ...]: the tool names, a subset of ``TOOL_NAMES``.
        """
        sandboxes = self._session.code_runtimes()
        try:
            session = self._session.state
        except KeyError:
            return tuple(
                name
                for name in TOOL_NAMES
                if name not in ("code_execute", "code_wait") or sandboxes
            )
        rules = session.commands
        offered = {
            "shell": not closed(rules),
            "read": True,
            "write": writes(session, self._session.mounts()),
            "ls": runs("ls", rules),
            "grep": runs("grep", rules),
            "glob": True,
            "code_execute": bool(sandboxes),
            "code_wait": bool(sandboxes)
            or self._session._code_cells.count(self._session.session_id) > 0,
        }
        offered["edit"] = offered["write"]
        return tuple(name for name in TOOL_NAMES if offered[name])

    async def offered(self) -> tuple[str, ...]:
        """The tools this session can use, its sessions loaded first, so a
        stored session answers with its own profile: what an async entry point
        lists and calls by.

        Returns:
            tuple[str, ...]: the tool names, a subset of ``TOOL_NAMES``.
        """
        await self._session._loaded()
        return self.names()

    def _absolute(self, path: str) -> str:
        """``path`` as a tool takes it: a relative one under the session's
        cwd, spelled as given.

        Args:
            path (str): the path the agent passed.
        """
        if path.startswith("/"):
            return path
        return self._session.state.cwd.rstrip("/") + "/" + path

    async def _versions(self) -> FileVersionTracker:
        """The read history this call uses: the session's, which every
        guarded table of the session shares, or this table's own when
        the guard is off. A call keeps the one it started with, so a
        restore during the call cannot mix two histories."""
        if self._own is not None:
            return self._own
        return await self._session._reads()

    async def _trace_builtin(
        self, name: str, run: Callable[[], Awaitable[ToolResult]]
    ) -> ToolResult:
        """Trace a builtin, including its streaming MCP implementation.

        Args:
            name (str): The builtin's fixed name.
            run (Callable): The session's implementation.
        """
        return await operation_result(
            self._session._record_clock,
            "tool.call",
            tool_attributes(name, self._session.session_id),
            run,
        )

    @builtin
    async def shell(self, command: str) -> ToolResult:
        """Run a command line in the session's shell.

        Args:
            command (str): The command line to run.

        Returns:
            ToolResult: The command's rendered output.
        """
        return _io_result(await self._session.shell(command))

    @builtin
    @one_call
    async def read(
        self, path: str, offset: int = 0, limit: int = DEFAULT_READ_LIMIT
    ) -> ToolResult:
        """Read a file as line-numbered text.

        Args:
            path (str): Virtual path; a relative one is taken under
                the session's cwd, spelled as given.
            offset (int): First line to show, zero-based.
            limit (int): Maximum number of lines to show.

        Returns:
            ToolResult: The numbered lines, or the failure.
        """
        versions = await self._versions()
        if not path.startswith("/"):
            path = self._session.state.cwd.rstrip("/") + "/" + path
        try:
            if await path_mode(versions.vfs, path) == MountMode.READ:
                if offset < 0 or limit < 0:
                    data = await versions.vfs.read(path)
                    return ToolResult(
                        number_lines(decode(data), offset, limit)
                    )
                stream = await versions.vfs.read(path, stream=True)
                data = await run_with_memory(
                    reader_of(versions.vfs).memory,
                    held_lines(stream, offset, limit),
                )
                return ToolResult(
                    number_lines(decode(data), 0, limit, skipped=offset)
                )
            if offset < 0 or limit < 0:
                data, mark_seen = await versions.read(path)
            else:
                found, mark_seen = await versions.read_lines(
                    path, offset, limit
                )
                data = found.data
                if not found.whole:
                    return ToolResult(
                        number_lines(decode(data), 0, limit, skipped=offset)
                    )
        except (OSError, ValueError, MemoryExhausted) as exc:
            if await missing(versions.vfs, path):
                return _error_result(f"Error: file '{path}' not found")
            return _error_result(error_text(exc))
        text = decode(data)
        lines = text.count("\n") + (1 if text and text[-1] != "\n" else 0)
        if offset == 0 and limit >= lines:
            mark_seen()
        return ToolResult(number_lines(text, offset, limit))

    async def write(self, path: str, content: str) -> ToolResult:
        """Write a file; an existing one must have been read in full first.

        A new file is created with its missing parents. An existing one
        is overwritten only when the agent was shown all of it and it did
        not change since, so a write never clobbers text the agent has not
        seen. A list of one for ``batch_write``.

        Args:
            path (str): Virtual path; a relative one is taken under
                the session's cwd, spelled as given.
            content (str): Text to write.

        Returns:
            ToolResult: The confirmation, or the failure.
        """
        return await self.batch_write([(path, content)])

    @builtin
    @one_call
    async def batch_write(self, files: list[tuple[str, str]]) -> ToolResult:
        """Write files, one or several, in one call.

        Every file is checked before any is written: one that exists must
        have been read in full and not changed since, and no file may be
        listed twice. A missing parent is made. Then all go in one
        ``Files.batch_write``: a store that writes a batch lands them
        together, any other lands each on its own, and the answer names
        each file written and each not.

        Args:
            files (list[tuple[str, str]]): each path with its text; a
                relative one is taken under the session's cwd.

        Returns:
            ToolResult: a line per file, or the failure.
        """
        versions = await self._versions()
        listed = [(self._absolute(path), content) for path, content in files]
        keys: set[str] = set()
        for path, _ in listed:
            key = versions.key(path)
            if key in keys:
                return _error_result(f"Error: file '{path}' is listed twice")
            keys.add(key)
            try:
                present = await versions.vfs.exists(path)
            except OSError as exc:
                return _error_result(error_text(exc))
            if present and not versions.has_read(path):
                if versions.read_too_long(path):
                    return _error_result(
                        f"Error: file '{path}' was too long to read in full "
                        f"(over {READ_BYTES // 1024 // 1024} MiB); "
                        "overwrite it in a command"
                    )
                return _error_result(
                    f"Error: file '{path}' exists; read all of it before "
                    "overwriting it"
                )
        try:
            for path, _ in listed:
                await ensure_parents(versions.vfs, path)
            failures = await versions.batch_write(listed)
        except (OSError, ValueError) as exc:
            return _error_result(error_text(exc))
        return batch_result(
            [
                (f"Written: {path}", path, failure)
                for (path, _), failure in zip(listed, failures, strict=True)
            ]
        )

    @builtin
    @one_call
    async def batch_edit(
        self, edits: list[tuple[str, str, str, bool]]
    ) -> ToolResult:
        """Make edits, one or several, in one call, in one file or many.

        Each edit's old string must appear in its file once, or it must
        replace every occurrence. Edits to one file apply in order, each
        to what the one before it left. Every file is read
        and every edit made before anything is written, so a file that
        changed since it was read or an edit that does not match writes
        nothing. Then the files go in one ``Files.batch_write``, as
        ``batch_write`` sends them.

        Args:
            edits (list[tuple[str, str, str, bool]]): each edit's path,
                old string, new string and whether it replaces every
                occurrence; a relative path is taken under the session's
                cwd.

        Returns:
            ToolResult: a line per file, or the failure.
        """
        versions = await self._versions()
        files: dict[str, tuple[str, list[tuple[int, str, str, bool]]]] = {}
        for number, (path, old, new, every) in enumerate(edits, 1):
            path = self._absolute(path)
            files.setdefault(versions.key(path), (path, []))[1].append(
                (number, old, new, every)
            )
        edit_versions: dict[str, str] = {}
        changed: list[tuple[str, str, int]] = []
        several = len(edits) > 1
        for path, steps in files.values():
            try:
                content = await versions.read_for_edit(path, edit_versions)
            except StaleWriteError as exc:
                return _error_result(error_text(exc))
            except (OSError, ValueError) as exc:
                if await missing(versions.vfs, path):
                    return _error_result(f"Error: file '{path}' not found")
                return _error_result(error_text(exc))
            occurrences = 0
            for number, old, new, every in steps:
                which = f"edit {number} ({path}): " if several else ""
                content, count = replace_text(content, old, new, every)
                if count == 0:
                    return _error_result(
                        f"Error: {which}string not found in file: '{old}'"
                    )
                if count > 1 and not every:
                    return _error_result(
                        f"Error: {which}string appears {count} times. "
                        "Pass replace_all=true"
                    )
                occurrences += count if every else 1
            changed.append((path, content, occurrences))
        try:
            failures = await versions.batch_write(
                [(path, content) for path, content, _ in changed],
                edits=edit_versions,
            )
        except (OSError, ValueError) as exc:
            return _error_result(error_text(exc))
        return batch_result(
            [
                (f"Edited: {path} ({count} occurrence(s))", path, failure)
                for (path, _, count), failure in zip(
                    changed, failures, strict=True
                )
            ]
        )

    async def edit(
        self,
        path: str,
        old_string: str,
        new_string: str,
        replace_all: bool = False,
    ) -> ToolResult:
        """Replace a string in an existing file; a list of one for
        ``batch_edit``.

        Args:
            path (str): Virtual path; a relative one is taken under
                the session's cwd, spelled as given.
            old_string (str): The text to find.
            new_string (str): The text to put in its place.
            replace_all (bool): True replaces every occurrence.

        Returns:
            ToolResult: The confirmation, or the failure.
        """
        return await self.batch_edit(
            [(path, old_string, new_string, replace_all)]
        )

    @builtin
    async def ls(self, path: str) -> ToolResult:
        """List a directory.

        Args:
            path (str): Virtual path.

        Returns:
            ToolResult: The listing, or the failure.
        """
        return _io_result(await self._session.shell(f"ls {shlex.quote(path)}"))

    @builtin
    async def grep(
        self,
        pattern: str,
        path: str,
        *,
        ignore_case: bool = False,
        fixed_strings: bool = False,
        include: str | None = None,
        context: int | None = None,
        files_with_matches: bool = False,
        count: bool = False,
        max_count: int | None = None,
    ) -> ToolResult:
        """Search recursively for a pattern, as ``grep -rn`` does.

        Each option is the GNU grep flag of the same name, and the line
        runs in the session's shell, so the search is the shell's own:
        the same policy, push-down and history as typing it. grep exits
        1 when nothing matched, an empty answer rather than a failure,
        so only an exit above 1 (a bad regex, an unreadable path) is a
        tool error.

        Args:
            pattern (str): The regex to search for.
            path (str): Virtual path to search under.
            ignore_case (bool): ``-i``.
            fixed_strings (bool): ``-F``.
            include (str | None): ``--include``, a file-name glob.
            context (int | None): ``-C``, lines around each match.
            files_with_matches (bool): ``-l``.
            count (bool): ``-c``.
            max_count (int | None): ``-m``, matches per file.

        Returns:
            ToolResult: The matches.
        """
        words = ["grep", "-rn"]
        if ignore_case:
            words.append("-i")
        if fixed_strings:
            words.append("-F")
        if files_with_matches:
            words.append("-l")
        if count:
            words.append("-c")
        if max_count is not None:
            words += ["-m", str(max_count)]
        if context is not None:
            words += ["-C", str(context)]
        if include is not None:
            words.append(shlex.quote(f"--include={include}"))
        words += ["-e", shlex.quote(pattern), shlex.quote(path)]
        io = await self._session.shell(" ".join(words))
        return ToolResult(io_to_str(io), io.exit_code > 1)

    @property
    def mcp(self) -> Mapping[str, MCPTool]:
        """Individual tools visible to this session, even without
        a sandbox. For a stored session await offered() first.
        """
        return {
            name: self._mcp_tool(fn)
            for name, fn in self._session._bound_tools("mcp").items()
        }

    def _mcp_tool(self, fn: ToolFunction) -> MCPTool:
        return MCPTool(
            fn.description,
            copy.deepcopy(dict(fn.input_schema)),
            functools.partial(self._invoke_mcp, fn.name, fn.owner, fn.words),
            fn.name,
            copy.deepcopy(fn.definition),
        )

    async def _invoke_mcp(
        self,
        name: str,
        owner: Activity | None,
        words: tuple[str, ...],
        arguments: Mapping[str, Any],
    ) -> ToolResult:
        await self._session._loaded()
        fn = self._session._bound_mcp(name)
        if not same_operation(fn, owner, words):
            return _error_result(f"{name}: tool unavailable")
        return await self._execute_mcp(fn, arguments)

    async def _execute_mcp(
        self, fn: ToolFunction, arguments: Mapping[str, Any]
    ) -> ToolResult:
        return await operation_result(
            self._session._record_clock,
            "tool.call",
            tool_attributes(fn, self._session.session_id),
            lambda: self._mcp_result(fn, arguments),
            arguments,
        )

    async def _mcp_result(
        self, fn: ToolFunction, arguments: Mapping[str, Any]
    ) -> ToolResult:
        if not isinstance(arguments, Mapping):
            return _error_result(f"{fn.name}: expected an object")
        if fn.operation is not None:
            result = await self._session._call_structured(fn, arguments)
            return ToolResult(
                mcp_text(result), result.get("isError") is True, result
            )
        text, failed = await invoke_function(
            fn, arguments, self._session._cli_shell
        )
        if fn.output_schema is None:
            return ToolResult(text, failed)
        result = fn.mcp_result(text, failed)
        return ToolResult(mcp_text(result), result["isError"] is True, result)

    def code_tool(self, runtime: CodeRuntime | None = None) -> CodeTool | None:
        """Bind code execution to this session for an agent SDK.

        With one available sandbox the agent supplies only code.
        With both, pass a runtime here to fix the language, or leave the
        choice to the agent. For a stored session await offered() first.

        Args:
            runtime (CodeRuntime | None): optionally pin Monty or QuickJS.

        Returns:
            CodeTool | None: the tool, or None if unavailable.
        """
        runtimes = tuple(
            name
            for name in self._session.code_runtimes()
            if runtime is None or name == runtime
        )
        if not runtimes:
            return None
        pinned = runtimes[0] if len(runtimes) == 1 else None

        async def execute(arguments: Mapping[str, Any]) -> ToolResult:
            return await self._execute_code(arguments, pinned)

        return CodeTool(
            code_execute_description(
                self._session._bound_tools(
                    "codex" if self._session.code_mode == "codex" else "code"
                ),
                runtimes,
                self._session.code_mode,
            )
            + "\n\n"
            + budget_description(self._session.code_mode_limits),
            code_execute_input(runtimes),
            execute,
            raw_js=pinned == "quickjs" and self._session.code_mode == "codex",
            wait=MCPTool(
                CODE_WAIT_DESCRIPTION,
                copy.deepcopy(CODE_WAIT_INPUT),
                self._wait_code,
                "code_wait",
            ),
        )

    def _with_code_progress(
        self, progress: Callable[[str], None]
    ) -> "MirageToolOperations":
        """Keep the preview listener local to one request."""
        tools = MirageToolOperations(self._session)
        tools._code_progress = progress
        return tools

    async def _execute_code(
        self,
        args: Mapping[str, Any],
        pinned: CodeRuntime | None,
    ) -> ToolResult:
        if not isinstance(args, Mapping) or not isinstance(
            args.get("code"), str
        ):
            return _error_result("code_execute: code must be a string\n")
        extras = args.keys() - {"code", "yield_time_ms", "max_output_tokens"}
        if extras and (pinned is not None or extras != {"runtime"}):
            return _error_result("code_execute: unexpected argument\n")
        if "runtime" in args and args["runtime"] not in ("monty", "quickjs"):
            return _error_result("code_execute: choose monty or quickjs\n")
        for key in ("yield_time_ms", "max_output_tokens"):
            if key in args and args[key] is None:
                return _error_result(
                    f"code_execute: {key} must be a nonnegative safe integer\n"
                )
        options = {
            key: args[key]
            for key in ("yield_time_ms", "max_output_tokens")
            if key in args
        }
        # Scope the field count to this dispatch, including adapter overrides.
        token = _code_input_count.set(len(args))
        try:
            return await self.code_execute(
                pinned or args.get("runtime"), args["code"], **options
            )
        finally:
            _code_input_count.reset(token)

    async def _wait_code(self, args: Mapping[str, Any]) -> ToolResult:
        if not isinstance(args, Mapping) or args.keys() - {
            "cell_id",
            "yield_time_ms",
            "max_tokens",
            "terminate",
        }:
            return _error_result("code_wait: unexpected argument\n")
        for key in ("yield_time_ms", "max_tokens"):
            if key in args and args[key] is None:
                return _error_result(
                    f"code_wait: {key} must be a nonnegative safe integer\n"
                )
        return await self.code_wait(
            args.get("cell_id", ""),
            yield_time_ms=args.get("yield_time_ms"),
            max_tokens=args.get("max_tokens"),
            terminate=args.get("terminate", False),
        )

    @builtin
    async def code_wait(
        self,
        cell_id: str,
        *,
        yield_time_ms: int | None = None,
        max_tokens: int | None = None,
        terminate: bool = False,
    ) -> ToolResult:
        """Collect this session's next batch of code output.

        Args:
            cell_id (str): handle returned by code_execute.
            yield_time_ms (int | None): how long to wait for completion.
            max_tokens (int | None): approximate budget for new output.
            terminate (bool): request cancellation and join cleanup.
        """
        if not isinstance(cell_id, str) or not cell_id:
            return _error_result(
                "code_wait: cell_id must be a nonempty string\n"
            )
        if not isinstance(terminate, bool):
            return _error_result("code_wait: terminate must be a boolean\n")
        try:
            if yield_time_ms is not None:
                checked_number("yield_time_ms", yield_time_ms)
            if max_tokens is not None:
                checked_number("max_tokens", max_tokens)
        except ValueError as error:
            return _error_result(f"code_wait: {error}\n")
        return _code_result(
            await self._session._code_cells.wait(
                self._session.session_id,
                cell_id,
                yield_time_ms,
                max_tokens,
                terminate,
                self._code_progress,
            )
        )

    async def code_execute(
        self,
        runtime: CodeRuntime | None,
        code: str,
        *,
        yield_time_ms: int | None = None,
        max_output_tokens: int | None = None,
        notify: Callable[[str], None] | None = None,
    ) -> ToolResult:
        """Run a program in the session and answer what it printed.

        The program runs as the line an agent would type, ``python3 -c``
        on Monty or ``node`` on QuickJS, so the session's profile, the
        policies, the limits and history treat it as that line. CLI
        functions run as commands. Structured operations receive their
        original arguments through the installed client. The line is
        placed on the sandbox's own machine, so a route policy cannot move
        it off the sandbox, while a policy that refuses or asks about it
        still does. JavaScript answers the way the workspace's code mode
        does: ``node -p`` under ``claude_code``, whose result is the
        program's last expression beside what it logged, and a module
        under ``codex``, which prints with ``text()``.

        Args:
            runtime (CodeRuntime | None): Monty for Python or QuickJS
                for JavaScript. None selects the only available sandbox.
            code (str): the program.
            yield_time_ms (int | None): return a cell ID after this interval.
            max_output_tokens (int | None): approximate budget for this batch.
            notify (Callable[[str], None] | None): receive progress directly.

        Returns:
            ToolResult: what the program printed, its failure, or that
            the workspace runs no such sandbox.
        """
        count = _code_input_count.get()
        if count is not None:
            _code_input_count.set(None)
        await self._session._loaded()
        sandboxes = self._session.code_runtimes()
        if runtime is None and len(sandboxes) == 1:
            runtime = sandboxes[0]
        attributes: dict[str, str | int | bool] = {
            "mirage.session.id": self._session.session_id
        }
        if count is not None:
            attributes["mirage.tool.input_count"] = count
        if runtime is not None and runtime in sandboxes:
            attributes["mirage.runtime"] = runtime
        return await operation_result(
            self._session._record_clock,
            "code.execute",
            attributes,
            lambda: self._run_code(
                runtime,
                code,
                sandboxes,
                yield_time_ms,
                max_output_tokens,
                notify,
            ),
        )

    async def _run_code(
        self,
        runtime: CodeRuntime | None,
        code: str,
        sandboxes: tuple[CodeRuntime, ...],
        yield_time_ms: int | None,
        max_output_tokens: int | None,
        notify: Callable[[str], None] | None,
    ) -> ToolResult:
        if runtime is None:
            return _error_result("code_execute: choose monty or quickjs\n")
        if runtime not in sandboxes:
            listed = ", ".join(sandboxes) or "none"
            return _error_result(
                f"code_execute: runtime {runtime!r} is not one of this "
                f"workspace's: {listed}\n"
            )
        try:
            source = parse_source(
                code,
                raw_js=runtime == "quickjs"
                and self._session.code_mode == "codex",
                yield_time_ms=yield_time_ms,
                max_output_tokens=max_output_tokens,
            )
        except ValueError as error:
            return _error_result(f"code_execute: {error}\n")
        code = source.code
        command = INTERPRETERS[runtime]
        if runtime == "monty":
            words = [command, "-c", code]
        elif self._session.code_mode == "codex":
            words = [command, "-m", "-e", code]
        else:
            words = [command, "-p", code]
        machine = self._session.code_machine(runtime)
        return _code_result(
            await self._session._code_cells.run(
                self._session.session_id,
                lambda control: self._session._code_shell(
                    shell_join(words), machine, control
                ),
                source.yield_time_ms,
                source.max_output_tokens,
                notify,
                self._code_progress,
            )
        )

    @builtin
    @one_call
    async def glob(self, pattern: str, path: str = "/") -> ToolResult:
        """Find files, not directories, whose path matches a pattern.

        The pattern is expanded by ``Session.glob``, the shell's own
        resolver: ``**`` matches any number of directories, and a
        relative pattern is matched under ``path``. A symlink to a file
        counts; a dangling one does not, nor does a match the workspace
        refuses to stat, since nothing says what it is. Any other failure
        propagates rather than pass for a short list.

        Args:
            pattern (str): A pathname pattern such as ``**/*.py``.
            path (str): Directory a relative pattern is matched under.

        Returns:
            ToolResult: One path per line, sorted.
        """
        try:
            matches = await self._session.glob(posixpath.join(path, pattern))
        except PermissionError as exc:
            logger.debug("glob refused for %s: %s", pattern, exc)
            matches = []
        except TooManyMatches as exc:
            return _error_result(exc.reason)
        files: list[str] = []
        for match in matches:
            try:
                if await self._session.vfs.is_file(match):
                    files.append(match)
            except PermissionError as exc:
                logger.debug("glob match refused for %s: %s", match, exc)
        return ToolResult("".join(f"{match}\n" for match in files))

    async def call(
        self, name: str, arguments: Mapping[str, Any]
    ) -> ToolResult:
        """Run one tool by name with its JSON input.

        The one entry every entry point shares: MCP, the HTTP routes, the CLI
        and the agent adapters hand a tool's name and its input, as the
        tool's ``*_INPUT`` schema reads it, to this method, so each
        tool answers the same way through each of them.

        Args:
            name (str): a built-in tool or a visible MCP operation.
            arguments (Mapping[str, Any]): the tool's input, already
                checked against its schema.

        Returns:
            ToolResult: The tool's answer.

        Raises:
            KeyError: No tool has the name, or the session's profile does
                not offer it (``offered``).
        """
        if name in TOOL_NAMES and name not in await self.offered():
            raise KeyError(name)
        if name == "shell":
            return await self.shell(arguments["command"])
        if name == "read":
            return await self.read(
                arguments["path"],
                int(arguments.get("offset", 0)),
                int(arguments.get("limit", DEFAULT_READ_LIMIT)),
            )
        if name == "write":
            files = arguments.get("files")
            if files is not None:
                if arguments.keys() & {"path", "content"}:
                    return _error_result(
                        "Error: pass files, or path and content, not both"
                    )
                return await self.batch_write(
                    [(one["path"], one["content"]) for one in files]
                )
            if not arguments.keys() >= {"path", "content"}:
                return _error_result("Error: pass path and content, or files")
            return await self.write(arguments["path"], arguments["content"])
        if name == "edit":
            edits = arguments.get("edits")
            if edits is not None:
                if arguments.keys() & _ONE_EDIT:
                    return _error_result(
                        "Error: pass edits, or path, old_string and "
                        "new_string, not both"
                    )
                return await self.batch_edit(
                    [
                        (
                            one["path"],
                            one["old_string"],
                            one["new_string"],
                            bool(one.get("replace_all", False)),
                        )
                        for one in edits
                    ]
                )
            if not arguments.keys() >= {"path", "old_string", "new_string"}:
                return _error_result(
                    "Error: pass path, old_string and new_string, or edits"
                )
            return await self.edit(
                arguments["path"],
                arguments["old_string"],
                arguments["new_string"],
                bool(arguments.get("replace_all", False)),
            )
        if name == "ls":
            return await self.ls(arguments["path"])
        if name == "grep":
            return await self.grep(
                arguments["pattern"],
                arguments["path"],
                ignore_case=bool(arguments.get("ignore_case", False)),
                fixed_strings=bool(arguments.get("fixed_strings", False)),
                include=arguments.get("include"),
                context=arguments.get("context"),
                files_with_matches=bool(
                    arguments.get("files_with_matches", False)
                ),
                count=bool(arguments.get("count", False)),
                max_count=arguments.get("max_count"),
            )
        if name == "glob":
            return await self.glob(
                arguments["pattern"], arguments.get("path", "/")
            )
        if name == "code_execute":
            return await self._execute_code(arguments, None)
        if name == "code_wait":
            return await self._wait_code(arguments)
        await self._session._loaded()
        fn = self._session._bound_mcp(name)
        if fn is None:
            raise KeyError(name)
        return await self._execute_mcp(fn, arguments)

    async def search(
        self,
        query: str,
        *,
        cli: bool = False,
        mcp: bool = False,
        code_mode: bool = False,
        limit: int = SEARCH_LIMIT,
    ) -> list[ToolMatch]:
        """Find visible operations and their names on the selected interfaces.

        Args:
            query (str): tool name, command, description or parameter.
            cli (bool): include virtual commands.
            mcp (bool): include individual MCP operations.
            code_mode (bool): include callable names by available interpreter.
            limit (int): maximum matches, from 1 to 100.
        """
        with operation_span(
            "tool.search", {"mirage.session.id": self._session.session_id}
        ) as span:
            await self._session._loaded()
            matches = search_tools(
                self._session._tool_catalog(),
                query,
                cli=cli,
                mcp=mcp,
                code_mode=code_mode,
                limit=limit,
            )
            span.set_attribute("mirage.search.candidate_count", len(matches))
            return matches

    async def list(self) -> list[ToolSourceSummary]:
        """List installed sources visible to this session, one per source."""
        with operation_span(
            "tool.list", {"mirage.session.id": self._session.session_id}
        ):
            await self._session._loaded()
            return sources(self._session._tool_catalog())


class ToolHost(Protocol):
    """A workspace or session that provides agent tools."""

    @property
    def tools(self) -> MirageToolOperations: ...


def code_mode(
    session: ToolHost, runtime: CodeRuntime | None = None
) -> CodeTool:
    """Bind code_execute and its code_wait companion for an agent SDK.

    Register CLIs before building the tool. Give the model its name,
    description and input schema. Pass the model's arguments to
    ``await tool.execute(args)`` to run code in this session. Register
    ``tool.wait`` to collect or stop a running cell.

    Args:
        session (ToolHost): A loaded Session or a Workspace to use its
            default session.
        runtime (CodeRuntime | None): Pin ``monty`` or ``quickjs``, or let
            the agent choose when both are available.

    Raises:
        ValueError: Code execution is unavailable for this session or runtime.
    """
    code = session.tools.code_tool(runtime)
    if code is None:
        raise ValueError("code_execute is unavailable for this session")
    return code
