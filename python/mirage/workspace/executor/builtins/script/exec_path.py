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

from mirage.context import (
    missing_program,
    pin_head,
    reset_caller,
    set_current_evaluation,
    set_program_invocation,
)
from mirage.errors.constants import FS_ERRORS
from mirage.errors.fs import fs_strerror
from mirage.io import IOResult
from mirage.io.types import ByteSource
from mirage.shell.bytes import decode_text
from mirage.shell.call_stack import CallStack
from mirage.shell.constants import CANNOT_EXECUTE_STATUS, NOT_FOUND_STATUS
from mirage.shell.join import shell_join
from mirage.shell.voice import shell_voice
from mirage.types import FileType
from mirage.utils.path import resolve_path
from mirage.workspace.evaluation import EvaluationContext, child_context
from mirage.workspace.executor.builtins.command.command import (
    handle_command_builtin,
)
from mirage.workspace.executor.builtins.script.bash import handle_bash
from mirage.workspace.executor.builtins.script.script import (
    is_binary,
    read_script_bytes,
    script_error,
)
from mirage.workspace.executor.deps import ExecuteNodeDeps
from mirage.workspace.lookup.lookup import path_program
from mirage.workspace.lookup.search import executable, stat_by
from mirage.workspace.types import ExecutionNode


def _env_split_string(words: list[str]) -> list[str]:
    """Consume env's ``-S``/``--split-string`` option on a shebang line.

    GNU env documents ``-S`` as the facility for passing an interpreter
    plus options through a shebang (the kernel hands env everything
    after it as one argument, and ``-S`` re-splits it), so the option
    is spelling, not a word: ``-S bash -x``, ``-Sbash -x`` and
    ``--split-string=bash -x`` all name bash. The line is already
    whitespace-split here, so consuming the option is all that is left.

    Args:
        words (list[str]): the words after env on a shebang line.
    """
    if not words:
        return words
    head = words[0]
    if head in ("-S", "--split-string"):
        return words[1:]
    if head.startswith("--split-string="):
        head = head[len("--split-string=") :]
    elif head.startswith("-S"):
        head = head[2:]
    else:
        return words
    return [head, *words[1:]] if head else words[1:]


def shebang_words(script: str) -> list[str]:
    """The interpreter words a script's first line names, env resolved.

    Args:
        script (str): the script text.
    """
    first = script.split("\n", 1)[0]
    if not first.startswith("#!"):
        return []
    words = first[2:].strip().split()
    if words and words[0].rsplit("/", 1)[-1] == "env":
        words = _env_split_string(words[1:])
    if words:
        words[0] = words[0].rsplit("/", 1)[-1]
    return words


async def handle_exec_path(
    deps: ExecuteNodeDeps,
    path: str,
    args: list[str],
    context: EvaluationContext,
    stdin: ByteSource | None = None,
    call_stack: CallStack | None = None,
    absent: (
        Callable[
            [],
            Awaitable[tuple[ByteSource | None, IOResult, ExecutionNode]],
        ]
        | None
    ) = None,
) -> tuple[ByteSource | None, IOResult, ExecutionNode]:
    """Run a slash-carrying head word as a program, bash's loader rule.

    bash hands a word containing a slash straight to the loader: no
    builtin, function, or install can claim it, and the file either
    runs or the shell reports why not. A file without an execute bit,
    or a pipe or device (a process substitution's ``/dev/fd/63``), is
    ``Permission denied`` before it is read, as the loader refuses it
    and as a PATH search does; Mirage's own programs under ``/usr/bin``
    always run.

    A shebang naming sh or bash (directly or via env) runs through the
    nested-shell machinery, as does a script with none: the shell checks
    each command it runs like a typed one, so a mount's ``exec`` mode is
    never asked. Any other interpreter word is re-dispatched as a
    command line, so ``#!/usr/bin/env python3`` reaches the python3
    command wherever the workspace routes it, ``exec`` check included,
    and an interpreter nobody registers answers with its own "command
    not found".

    The value's ``dispatch`` reads the file, its ``execute_fn`` runs a
    program line in this session, its ``registry`` identifies the
    program view and its ``namespace`` resolves links to program files;
    its ``sink`` is where the script's statements write as they finish
    (None returns them), and its ``job_table`` holds the caller's jobs,
    which a shell script starts a table of its own beside.

    Args:
        deps (ExecuteNodeDeps): what the program runs against.
        path (str): the head word, as typed.
        args (list[str]): the words after it, positional for the script.
        context (EvaluationContext): the evaluation's session and frame.
        stdin (ByteSource | None): input stream for the script.
        call_stack (CallStack | None): the caller's frames, whose nesting
            a shell script counts on from.
        absent (Callable | None): runs the path where a runtime takes
            programs Mirage does not have, when no file of Mirage's is
            there; None answers ``No such file or directory``.
    """
    dispatch = deps.dispatch
    execute_fn = deps.execute_fn
    registry = deps.registry
    sink = deps.sink
    session = context.session
    name = path_program(
        path, session, registry, deps.namespace.session_links(session)
    )
    if name is None:
        row = await stat_by(dispatch)(resolve_path(path, session.cwd))
        if (
            row is not None
            and row.type is not FileType.DIRECTORY
            and not executable(row)
        ):
            lead, _, _ = missing_program(path)
            return script_error(
                lead, "Permission denied", CANNOT_EXECUTE_STATUS, path
            )
    try:
        data = await read_script_bytes(dispatch, path, session.cwd)
    except FS_ERRORS as exc:
        strerror = fs_strerror(exc)
        if strerror is None:
            raise
        if absent is not None and isinstance(exc, FileNotFoundError):
            return await absent()
        code = (
            NOT_FOUND_STATUS
            if isinstance(exc, FileNotFoundError)
            else CANNOT_EXECUTE_STATUS
        )
        lead, _, file_lead = missing_program(path)
        if isinstance(exc, IsADirectoryError) and not file_lead:
            # The loader refuses a directory as EACCES, which a program
            # that execs it reports; only the shell names a directory.
            strerror = "Permission denied"
        return script_error(lead, strerror, code, path)
    if is_binary(data):
        return script_error(
            f"{shell_voice()}{path}",
            "cannot execute binary file: Exec format error",
            CANNOT_EXECUTE_STATUS,
            path,
        )
    script = decode_text(data)
    if name is not None:
        # The read above enforces visibility and path policy. Dispatch the
        # target through its own command gate, without requiring permission
        # for the stub's implementation helper, `command`. It runs as the
        # program, as an `exec`'d or `env`'d head does: `/usr/bin/printf
        # -v x` prints `-v`, and PATH is not searched for it again.
        context = child_context(context)
        session = context.session
        child_token = set_current_evaluation(context)
        token = set_program_invocation(session)
        pinned = pin_head(name)
        try:
            return await handle_command_builtin(
                execute_fn,
                ["--", name, *args],
                session,
                registry,
                stdin,
                sink=sink,
            )
        finally:
            reset_caller(pinned)
            reset_caller(token)
            reset_caller(child_token)
    words = shebang_words(script)
    interp = words[0] if words else "sh"
    if interp in ("sh", "bash"):
        return await handle_bash(
            dispatch,
            execute_fn,
            [*words[1:], path, *args],
            context,
            stdin,
            interp,
            sink,
            deps.job_table,
            call_stack,
        )
    line = shell_join([*words, path, *args])
    io = await execute_fn(
        line, session_id=session.session_id, stdin=stdin, sink=sink
    )
    return (
        io.stdout,
        io,
        ExecutionNode(
            command=f"{path} " + " ".join(args) if args else path,
            exit_code=io.exit_code,
        ),
    )
