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

from collections.abc import Awaitable, Callable

from mirage._rs import ShellTree
from mirage.commands.builtin.utils.paths import resolve_path_stat
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import eisdir, fs_strerror
from mirage.io import IOResult
from mirage.io.async_line_iterator import SharedInput
from mirage.io.cooperative import read_prefix
from mirage.io.memory import check_memory
from mirage.io.stream import async_chain
from mirage.io.types import materialize
from mirage.rs.shell import parse_shell
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import decode_text, encode_text
from mirage.shell.constants import (
    CANNOT_EXECUTE_STATUS,
    NOT_FOUND_STATUS,
    STDIN_PATHS,
)
from mirage.shell.escapes import ends_escaped
from mirage.shell.types import NodeType as NT
from mirage.types import FileType, PolicyDecision
from mirage.utils.path import resolve_path
from mirage.workspace.executor.builtins.alias import expanding_aliases
from mirage.workspace.executor.builtins.scope import _to_scope
from mirage.workspace.executor.statement import (
    restore_status,
    snapshot_status,
)
from mirage.workspace.session import SessionState
from mirage.workspace.types import ExecutionNode

# The status of an array bash cannot read: it drops that line alone, and
# the reader goes on past it.
ARRAY_REFUSAL_STATUS = 1


def script_error(
    prefix: str, message: str, code: int, command: str | None = None
) -> tuple[None, IOResult, ExecutionNode]:
    """A diagnostic from a shell that never got as far as running.

    ``prefix`` and ``command`` come apart because bash reports itself by
    ``argv[0]``, which for a script operand is the operand: the recorded
    command still has to be the builtin that ran, not a file path.

    Args:
        prefix (str): what the line reports itself as, before the colon.
        message (str): the rest of the line, without the newline.
        code (int): the exit status.
        command (str | None): what to record the failure under, when
            that is not the prefix.
    """
    err = encode_text(f"{prefix}: {message}\n")
    return (
        None,
        IOResult(exit_code=code, stderr=err),
        ExecutionNode(command=command or prefix, exit_code=code, stderr=err),
    )


# The head of a file bash samples before it runs it, which tells a binary
# from a script (``is_binary``).
SAMPLE_BYTES = 80


async def read_script_bytes(
    dispatch: DispatchFn, path: str, cwd: str, sample: bool = False
) -> bytes:
    """Read a script file through the op dispatcher.

    Every way of running a script off a mount comes through here, so a
    backend quirk is answered once rather than per caller. The one
    answered today is a directory, which only a real filesystem reports
    as EISDIR on read: a keyed backend has no directory object to open
    and answers ENOENT, ssh's raw error carries no errno, and WebDAV
    serves the collection's HTML listing as bytes, which a loader that
    read first would then run as a script. So the stat probe runs
    before the read, and asks both channels a backend can answer on,
    since on a prefix store a directory is the set of keys under it
    rather than an object. A stat miss alone proves nothing (absence
    takes two channels), so only a positive directory answer is acted
    on and the read still owns "no such file".

    The caller owns the diagnostic: `source` and a nested shell word
    the same failure differently and exit differently on it.

    Args:
        dispatch (DispatchFn): op dispatcher, used to read the file.
        path (str): the script operand, as typed.
        cwd (str): working directory a relative operand resolves against.
        sample (bool): read only the head bash samples (``SAMPLE_BYTES``)
            and stop the read there.
    """
    scope = _to_scope(resolve_path(path, cwd))
    stat = await resolve_path_stat(dispatch, scope)
    if stat is not None and stat.type == FileType.DIRECTORY:
        raise eisdir(path)
    if sample:
        stream, _ = await dispatch("read", scope, stream=True)
        return await read_prefix(stream or b"", SAMPLE_BYTES)
    data, _ = await dispatch("read", scope)
    if data is None:
        return b""
    return await materialize(data)


def names_stdin(path: str, cwd: str) -> bool:
    """Whether a script operand names the shell's own input
    (``/dev/stdin``, ``/dev/fd/0``), which bash reads the script from.

    Args:
        path (str): the script operand, as typed.
        cwd (str): working directory a relative operand resolves against.
    """
    return resolve_path(path, cwd) in STDIN_PATHS


async def read_script_text(dispatch: DispatchFn, path: str, cwd: str) -> str:
    """Read a script file as text, a byte UTF-8 cannot read replaced.

    Args:
        dispatch (DispatchFn): op dispatcher, used to read the file.
        path (str): the script operand, as typed.
        cwd (str): working directory a relative operand resolves against.
    """
    return decode_text(await read_script_bytes(dispatch, path, cwd))


def is_binary(data: bytes) -> bool:
    # Bash checks ELF magic and NUL before the first newline in its
    # initial 80-byte sample, not whether the entire file is UTF-8.
    return (
        data.startswith(b"\x7fELF")
        or b"\0" in data[:SAMPLE_BYTES].split(b"\n", 1)[0]
    )


async def read_script_file(
    dispatch: DispatchFn,
    name: str,
    path: str,
    session: SessionState,
) -> tuple[str, None] | tuple[None, tuple[None, IOResult, ExecutionNode]]:
    """Read a script file operand, or the failure bash reports for it.

    GNU splits the diagnostics by how far startup got, and both halves
    fall out of the errno rather than being listed case by case. A file
    the shell cannot open at all is blamed on the shell, and only a
    missing one is exit 127 (``bash: run.sh: No such file or directory``);
    anything it found but could not run is 126 (``Permission denied``,
    ``Not a directory``). A directory is the exception, because it opens
    fine and fails on the first read, by which point ``$0`` is already the
    operand, so bash prints it twice (``/tmp: /tmp: Is a directory``, exit
    126). Reproduced rather than tidied up: it is what an agent copying a
    message into a search box will find.

    Args:
        dispatch (DispatchFn): op dispatcher, used to read the file.
        name (str): the head word, used as the diagnostic prefix.
        path (str): the script operand, as typed.
        session (SessionState): shell session state, for the working directory.
    """
    try:
        data = await read_script_bytes(dispatch, path, session.cwd)
        if is_binary(data):
            return None, script_error(
                path,
                f"{path}: cannot execute binary file",
                CANNOT_EXECUTE_STATUS,
                name,
            )
        return decode_text(data), None
    except FS_ERRORS as exc:
        strerror = fs_strerror(exc)
        if isinstance(exc, IsADirectoryError):
            return None, script_error(
                path,
                f"{path}: {strerror}",
                CANNOT_EXECUTE_STATUS,
                command=name,
            )
        code = (
            NOT_FOUND_STATUS
            if isinstance(exc, FileNotFoundError)
            else CANNOT_EXECUTE_STATUS
        )
        return None, script_error(name, f"{path}: {strerror}", code)


async def run_input(
    execute: Callable[[str], Awaitable[IOResult]],
    session: SessionState,
    source: SharedInput,
) -> IOResult:
    """Run a script read from the shell's own input a command at a time,
    as bash's reader does (``bash < file``, ``cmd | bash``, ``bash
    /dev/stdin``).

    Lines come off ``source`` until they make a whole command, which then
    runs with the rest of ``source`` as its standard input: a ``read`` or
    ``cat`` in it takes the lines after it, and the reader goes on from
    wherever they stopped. Each command keeps its rows in the script, so
    its diagnostics and ``$LINENO`` count from the script's first line.
    A command bash cannot parse ends the shell after its refusal, as
    ``exit`` and ``set -e`` do; a blank or comment line leaves ``$?``.
    Inside a heredoc's body only a line that could end it is parsed
    again: one starting with its delimiter, or one a line continuation
    joins on. The command read so far, and the output the commands
    return when no sink takes it, count against the memory budget.

    Args:
        execute (Callable[[str], Awaitable[IOResult]]): runs one command
            in the shell, on ``source``.
        session (SessionState): the shell reading its input.
        source (SharedInput): the input, shared with what it runs.

    Returns:
        IOResult: what the commands returned of their output (none when
        they wrote as they ran), the status of the last that ran, and
        the latest policy decision that refused one, as merging the
        results of a ``-c`` string keeps it.
    """
    row = 0
    status = 0
    decision: PolicyDecision | None = None
    stdout: list[bytes] = []
    stderr: list[bytes] = []
    kept = 0
    session.shell_exited = False
    while not session.shell_exited:
        text = ""
        size = 0
        rows = 0
        parsed = 0
        tree = None
        awaited: tuple[bytes, bool] | None = None
        escaped = False
        while True:
            line = await source.lines.readline()
            if line is None:
                break
            size += len(line) + 1
            check_memory(size)
            text += decode_text(line) + "\n"
            rows += 1
            joined, escaped = escaped, ends_escaped(line)
            if (
                awaited is not None
                and not joined
                and not _closes_body(line, awaited)
            ):
                continue
            tree = _parse_input(text, session)
            parsed = rows
            awaited = tree.awaits
            if not tree.reads_on:
                break
        if tree is None:
            break
        if parsed != rows:
            tree = _parse_input(text, session)
        commands = any(
            child.is_named and child.type != NT.COMMENT
            for child in tree.root_node.children
        )
        held = snapshot_status(session)
        session._parse_from = row
        io = await execute(text)
        stdout.append(await io.materialize_stdout())
        stderr.append(await io.materialize_stderr())
        kept += len(stdout[-1]) + len(stderr[-1])
        check_memory(kept)
        row += rows
        if commands or session.shell_exited:
            status = io.exit_code
        else:
            restore_status(session, held, session.status_writer)
        if io.decision is not None:
            decision = io.decision
        refusal = tree.error
        if refusal is not None and refusal[1] != ARRAY_REFUSAL_STATUS:
            break
    written = [chunk for chunk in stdout if chunk]
    return IOResult(
        stdout=async_chain(written) if written else None,
        stderr=b"".join(stderr) or None,
        exit_code=status,
        decision=decision,
    )


def _parse_input(text: str, session: SessionState) -> ShellTree:
    return parse_shell(
        text,
        expanding_aliases(session),
        bool(session.shopts.get("extglob", False)),
    )


def _closes_body(line: bytes, awaited: tuple[bytes, bool]) -> bool:
    delimiter, dash = awaited
    return (line.lstrip(b"\t") if dash else line).startswith(delimiter)
