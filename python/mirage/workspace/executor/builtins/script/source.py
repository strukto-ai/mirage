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
from typing import Any

from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import enoent, fs_strerror
from mirage.errors.types import NoMountError
from mirage.io import IOResult
from mirage.io.types import ByteSource, materialize
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import decode_text
from mirage.shell.call_stack import CallStack
from mirage.shell.console import JobConsole
from mirage.shell.errors import ExitSignal, ReturnSignal
from mirage.shell.voice import shell_voice
from mirage.types import PathSpec, word_text
from mirage.workspace.executor.builtins.scope import _scope_path
from mirage.workspace.executor.builtins.script.script import (
    names_stdin,
    read_script_text,
    script_error,
)
from mirage.workspace.executor.builtins.shared import builtin_usage
from mirage.workspace.executor.builtins.types import BuiltinCall, Result
from mirage.workspace.executor.control import ended, returning
from mirage.workspace.executor.statement import fd0_binding, statement_stdin
from mirage.workspace.session import SessionState
from mirage.workspace.session.budget import args_bytes, check_env, frames_bytes
from mirage.workspace.session.state import (
    positional_params,
    set_positional_params,
    visible_env,
)
from mirage.workspace.types import ExecutionNode


async def _read_source(
    dispatch: DispatchFn, file: str, cwd: str
) -> str | None:
    """A file's text, or None where the file is the shell's own input
    (``/dev/stdin``, ``/dev/fd/0``), which the caller reads instead.

    Args:
        dispatch (DispatchFn): op dispatcher, used to read the file.
        file (str): the file as looked up.
        cwd (str): working directory a relative file resolves against.
    """
    if names_stdin(file, cwd):
        return None
    return await read_script_text(dispatch, file, cwd)


async def _source_file(
    dispatch: DispatchFn,
    session: SessionState,
    path: str | PathSpec,
    stdin: ByteSource | None,
) -> tuple[str, str, bool]:
    """The file ``source`` reads, as ``BASH_SOURCE`` names it, its text
    and whether it is the shell's own input: a name with no slash is
    looked up on PATH first under ``sourcepath``, then, outside posix
    mode, in the working directory, where ``/dev/stdin`` is the input.

    Args:
        dispatch (DispatchFn): op dispatcher, used to read the file.
        session (SessionState): shell session state.
        path (str | PathSpec): the operand as typed.
        stdin (ByteSource | None): the shell's input, read whole where
            the file found is ``/dev/stdin``.
    """
    name = word_text(path)
    found: tuple[str, str | None] | None = None
    if "/" not in name and session.shopts.get("sourcepath", True):
        search = visible_env(session).get("PATH")
        if search is not None:
            for directory in search.split(":"):
                candidate = (
                    f"{directory.rstrip('/')}/{name}" if directory else name
                )
                try:
                    found = (
                        candidate,
                        await _read_source(dispatch, candidate, session.cwd),
                    )
                    break
                except (
                    FileNotFoundError,
                    NotADirectoryError,
                    IsADirectoryError,
                    NoMountError,
                ):
                    continue
            if found is None and session.shell_options.get("posix"):
                raise enoent(name)
    if found is None:
        found = (
            name,
            await _read_source(dispatch, _scope_path(path), session.cwd),
        )
    origin, text = found
    if text is not None:
        return origin, text, False
    data = b"" if stdin is None else await materialize(stdin)
    return origin, decode_text(data), True


async def handle_source(
    dispatch: DispatchFn,
    execute_fn: Callable[..., Any],
    path: str | PathSpec,
    session: SessionState,
    args: list[str] | None = None,
    stdin: ByteSource | None = None,
    call_stack: CallStack | None = None,
    sink: JobConsole | None = None,
    name: str = "source",
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Read a script file and execute it in the calling shell.

    Unlike a nested shell, a sourced file *is* the caller, so whatever
    it sets stays set: `source f` where f runs `set -x` leaves the
    caller tracing. It runs in a frame of its own, which ``return``
    ends, ``FUNCNAME`` names ``source`` and the RETURN action runs in as
    it returns; a ``break`` in it ends a caller's loop. An empty name
    fails as a missing file does, and bash blames a file it cannot read
    on itself, not the builtin.

    Args:
        dispatch (DispatchFn): op dispatcher, used to read the file.
        execute_fn (Callable): runs the script text in this session.
        path (str | PathSpec): the script to source.
        session (SessionState): shell session state.
        args (list[str] | None): positional parameters to expose to the
            script, which replace ``$1..$#`` while it runs; a ``set --``
            in it outside a function replaces the caller's too. When
            omitted the parameters in scope are the script's, and a
            ``shift`` or ``set --`` in it changes them.
        stdin (ByteSource | None): the caller's standard input, which
            the script's statements read in turn.
        call_stack (CallStack | None): the caller's frames, which the
            file runs on: sourced inside a function it sees the
            function's parameters, its locals and its loops.
        sink (JobConsole | None): where the script's statements write as
            they finish, None to return them.
        name (str): the builtin as typed, ``source`` or ``.``.
    """
    raw = _scope_path(path)
    if word_text(path) == "":
        return script_error(
            shell_voice(), "No such file or directory", 1, command="source "
        )
    try:
        origin, script, took_input = await _source_file(
            dispatch, session, path, stdin
        )
        if took_input:
            stdin = None
    except IsADirectoryError:
        return script_error(
            f"{shell_voice()}{name}",
            f"{raw}: is a directory",
            1,
            f"source {raw}",
        )
    except FS_ERRORS as exc:
        return script_error(
            f"{shell_voice()}{raw}", f"{fs_strerror(exc)}", 1, f"source {raw}"
        )
    cs = (
        call_stack
        if call_stack is not None
        else CallStack(session.shell_nesting)
    )
    cs.admit(name)
    params = args or list(positional_params(session, cs))
    check_env(session, 0, args_bytes(params), frames_bytes(cs))
    cs.push(params, "source", True, session.line_number)
    outer_names = session.function_names
    if outer_names is not None:
        session.function_names = cs.function_names()
    outer_lines = session.call_lines
    session.call_lines = cs.call_lines()
    # Its diagnostics name the file, as spelled, and count its own lines.
    outer_name = session._parse_name
    outer_head = session._parse_head
    outer_sources = session.source_files
    session.source_files = (origin, *outer_sources)
    session._parse_name = origin
    session._parse_head = f"{session._parse_name}: "
    session._parse_from = 0
    bound = fd0_binding(session)
    try:
        try:
            io = await execute_fn(
                script,
                session_id=session.session_id,
                stdin=stdin,
                sink=sink,
                call_stack=cs,
            )
        except ReturnSignal as sig:
            io = ended(sig)
        finally:
            # The RETURN trap speaks as the caller, as bash's does.
            session._parse_name = outer_name
            session._parse_head = outer_head
            session._parse_from = None
        stdout, io = await returning(
            execute_fn,
            session,
            statement_stdin(session, stdin, bound),
            cs,
            io.stdout,
            io,
        )
    except ExitSignal as sig:
        sig.sourced = True
        raise
    finally:
        frame = cs.pop()
        if session.function_names is not None:
            session.function_names = outer_names
        session.call_lines = outer_lines
        session.source_files = outer_sources
        # A file sourced with no arguments shares its caller's, so a `set
        # --` in it is the caller's own; one given arguments hands back
        # what a `set --` made of them, outside a function only.
        if not args:
            cs.current.replaced_args |= frame.replaced_args
        if not args or (frame.replaced_args and not cs.function_depth):
            set_positional_params(session, cs, frame.positional)
    return (
        stdout,
        io,
        ExecutionNode(command=f"source {raw}", exit_code=io.exit_code),
    )


async def source_builtin(call: BuiltinCall) -> Result:
    """The ``source`` / ``.`` arm.

    Positional parameters keep the words as typed, so a path operand
    contributes its spelling, not its resolved mount path.

    Args:
        call (BuiltinCall): the invocation.
    """
    operands = list(call.argv.operands)
    name = str(call.argv.name)
    if not operands:
        return script_error(
            f"{shell_voice()}{name}",
            "filename argument required\n" + builtin_usage(name).rstrip("\n"),
            2,
            name,
        )
    return await handle_source(
        call.dispatch,
        call.execute_fn,
        operands[0],
        call.context.session,
        [word_text(o) for o in operands[1:]],
        call.stdin,
        call.call_stack,
        call.sink,
        name,
    )
