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

import asyncio
import logging
from collections.abc import (
    AsyncGenerator,
    AsyncIterator,
)
from contextlib import aclosing
from dataclasses import dataclass, replace
from datetime import tzinfo

from mirage.commands.builtin.constants import EXEC_PLACEHOLDER
from mirage.commands.builtin.find_printf import compile_printf, render_printf
from mirage.commands.builtin.general.interpreter import line_output
from mirage.commands.builtin.types import (
    ExecAction,
    FindAction,
    PrintfAction,
    RowAction,
)
from mirage.commands.builtin.utils.files0 import listed_names
from mirage.commands.builtin.utils.formatting import format_find_ls
from mirage.commands.builtin.utils.identity import Identity
from mirage.commands.builtin.utils.links import link_view
from mirage.context import (
    current_caller,
    get_current_evaluation,
    get_current_session,
    reset_caller,
    set_program_invocation,
)
from mirage.context.session_context import with_caller
from mirage.core.generic import find_eval
from mirage.core.generic import types as find_types
from mirage.core.generic.find import depth_first_order
from mirage.errors.classify import is_entry_error
from mirage.errors.fs import ebusy, enoent, enotempty, strerror_of
from mirage.errors.posix import posix_phrase
from mirage.errors.types import BadDescriptorError, FsCondition
from mirage.execution.process.table import ProcessTable
from mirage.io.cooperative import CHUNK_SIZE
from mirage.io.stream import (
    OutputStream,
    SharedStdin,
    close_quietly,
    drain,
    ensure_stream,
)
from mirage.io.types import (
    ByteSource,
    ClosedPipe,
    IOResult,
    OutputState,
    PathRecord,
    UnreadableInput,
    materialize,
)
from mirage.rs.find import FindExpr
from mirage.rs.stream import OpenStream, close_stream
from mirage.runtime.types import DispatchFn
from mirage.shell.bytes import encode_text
from mirage.shell.console import JobConsole
from mirage.shell.console.pipe import PipeConsole
from mirage.shell.console.types import Channel
from mirage.shell.constants import SIGPIPE_STATUS
from mirage.shell.join import shell_join
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.path import resolve_path
from mirage.utils.quote import quote_arg
from mirage.utils.timezone import zone_from_env
from mirage.view.types import StatPath
from mirage.workspace.dispatcher.reader import NamespaceReader
from mirage.workspace.evaluation import EvaluationContext
from mirage.workspace.executor.broken_pipe import broken_pipe
from mirage.workspace.executor.builtins.constants import (
    EXEC_BYTES,
    STANDARD_WIDTH,
    UNUSED_BYTES,
)
from mirage.workspace.executor.builtins.shared import environment_bytes
from mirage.workspace.executor.fork import fork_command
from mirage.workspace.executor.statement import outside_of
from mirage.workspace.expand.types import ExecuteFn
from mirage.workspace.files import Files, reader_of
from mirage.workspace.lookup.constants import SHELL_ONLY_BUILTINS
from mirage.workspace.lookup.lookup import lookup_all
from mirage.workspace.lookup.search import executable, on_path
from mirage.workspace.lookup.types import Consumer, FoundFile, OffPath
from mirage.workspace.mount import MountRegistry
from mirage.workspace.session import SessionState, env_snapshot

logger = logging.getLogger(__name__)

_CANNOT_FORK = b"find: cannot fork: Resource temporarily unavailable\n"
_CANNOT_FIT = (
    b"find: cannot fit single argument within argument list size limit\n"
)


def exec_words(action: ExecAction, paths: list[str]) -> list[str]:
    """The argv one ``-exec`` run becomes, matches substituted.

    A per-match run substitutes every ``{}`` inside every word (``x{}y``
    is ``xd/a.txty``); a batched run replaces its one bare ``{}`` with
    the matches, one word each. The head is substituted like any other
    word, which is what lets ``-exec {} \\;`` run each match itself.
    ``-execdir`` hands its matches in already spelled ``./name``.

    Args:
        action (ExecAction): the action.
        paths (list[str]): the match, or every match for a batched run.
    """
    words: list[str] = []
    for word in action.argv:
        if action.batch and word == EXEC_PLACEHOLDER:
            words.extend(paths)
        elif not action.batch:
            words.append(word.replace(EXEC_PLACEHOLDER, paths[0]))
        else:
            words.append(word)
    return words


def exec_width(session: SessionState | None) -> int:
    """The bytes one batched ``-exec`` command line holds, each word and
    its NUL, the command's own words included: 128 KiB, or what the
    session's environment leaves of exec's 2 MiB, as the reference's find
    fills it.

    Args:
        session (SessionState | None): the session the commands run under;
            None counts no environment.
    """
    return min(
        STANDARD_WIDTH,
        EXEC_BYTES
        - (0 if session is None else environment_bytes(session))
        - UNUSED_BYTES,
    )


def _command_bytes(action: ExecAction) -> int:
    """The bytes a batched run's own words take of its command line,
    each with its NUL.

    Args:
        action (ExecAction): the batched action.
    """
    return sum(
        len(encode_text(word)) + 1
        for word in action.argv
        if word != EXEC_PLACEHOLDER
    )


@dataclass(frozen=True, slots=True)
class HeadAnswer:
    """What ``execvp`` comes to for a head word (``program_head``).

    Args:
        failure (str | None): the error it fails with (``No such file
            or directory``, ``Permission denied``); None when it runs.
        file (str | None): the file in the workspace PATH found for the
            name, which runs by its path; for a path that cannot run,
            the one it resolves to, which ``exec`` names; None otherwise.
        shadowed (bool): a shell function of the name stands in front
            of the program, which the run passes over.
    """

    failure: str | None
    file: str | None = None
    shadowed: bool = False


async def program_head(
    head: str,
    session: SessionState | None,
    registry: MountRegistry,
    cwd: str,
    stat_path: StatPath | None,
    links: NamespaceReader | None,
    environ: bool = True,
) -> HeadAnswer:
    """What ``execvp`` comes to for a head word (``find -exec``,
    ``exec``): whether it finds the program, and whether a shell
    function shadows it.

    A head carrying a slash is a file the loader runs, which no
    builtin, function or CLI can claim, so it is statted where the
    line would read it: one the loader does not run (no execute bit, a
    directory, a pipe) is ``Permission denied``, as on PATH. Any other
    head is searched on PATH, as ``execvp`` searches it: a file in the
    workspace runs, one without an execute bit is ``Permission
    denied``, and a name PATH reaches none of Mirage's programs for is
    missing. Where PATH leaves it to them, it is looked up by name
    across the layers dispatch consults. A
    shell function is not found either, nor a builtin that is the
    shell's own: GNU execs the head through ``execvp``, which sees
    programs and nothing the shell defined, so ``f(){ :; }; find d
    -exec f {} \\;`` and ``find d -exec cd {} \\;`` report ``No such
    file or directory`` per match while ``-exec echo`` or ``-exec sh
    -c`` runs (``SHELL_ONLY_BUILTINS`` names the shell's own). Every
    layer is asked, not the winner: ``execvp`` never sees the function
    ``cat(){ ...; }`` defines, so ``-exec cat`` still finds the
    program, and the run bypasses the function the way ``command``
    does.

    Args:
        head (str): the first word of the action.
        session (SessionState | None): the shell looking it up, None
            outside one.
        registry (MountRegistry): where a name is looked up.
        cwd (str): the session's working directory.
        stat_path (StatPath | None): dispatcher stat, None outside a
            workspace, where the loader answers for itself.
        links (NamespaceReader | None): the session's links, which PATH's
            entries are followed through.
        environ (bool): search the PATH the environment exports, as
            ``execvp`` does; False searches the shell's own, as its
            ``exec`` does.
    """
    missing = "No such file or directory"
    if "/" in head:
        target = resolve_path(head, cwd)
        row = await stat_path(target) if stat_path is not None else None
        if stat_path is not None and row is None:
            return HeadAnswer(missing, target)
        if row is not None and not executable(row):
            return HeadAnswer("Permission denied", target)
        return HeadAnswer(None)
    sess = session
    if sess is None:
        return HeadAnswer(None)
    layers = lookup_all(head, sess, registry)
    # A function is invisible to execvp, and `command` masks it for the
    # run; no alias rewrites a program line.
    shadowed = Consumer.FUNCTION in layers
    found = (
        await on_path(
            head,
            sess,
            registry,
            stat_path,
            links,
            shell=False,
            environ=environ,
        )
        if stat_path is not None
        else None
    )
    if isinstance(found, FoundFile):
        denied = None if found.executable else "Permission denied"
        return HeadAnswer(denied, found.path, shadowed)
    if found is OffPath.MISSING:
        return HeadAnswer(missing, None, shadowed)
    program = any(
        layer is not Consumer.FUNCTION
        and (layer is not Consumer.SESSION or head not in SHELL_ONLY_BUILTINS)
        for layer in layers
    )
    return HeadAnswer(None if program else missing, None, shadowed)


def ran_file(path: str) -> str:
    """How a file PATH found is named to run it by its path: as found,
    or under ``./`` for one an empty entry found in the working
    directory, whose name alone would be searched again.

    Args:
        path (str): the file as the search spelled it.
    """
    return path if "/" in path else f"./{path}"


def exec_dir(path: str) -> tuple[str, str]:
    """Where ``-execdir`` runs for one row and what ``{}`` becomes: the
    directory the row is printed under and ``./`` plus its last name, so
    ``d/a.txt`` runs in ``d`` as ``./a.txt`` and a start point ``.`` in
    ``.`` as ``./.``.

    Args:
        path (str): the row as find printed it.
    """
    trimmed = path.rstrip("/") or "/"
    head, slash, name = trimmed.rpartition("/")
    if not slash:
        return ".", "./" + name
    return head or "/", "./" + name


def ok_prompt(action: ExecAction, path: str) -> bytes:
    """What ``-ok`` and ``-okdir`` ask on stderr before a run: the head
    word as typed, ``...``, and the row as find printed it, both
    unquoted and with no newline, so ``-okdir`` names ``d/a.txt`` too.

    Args:
        action (ExecAction): the action.
        path (str): the row as find printed it.
    """
    return encode_text(f"< {action.argv[0]} ... {path} > ? ")


async def ok_answer(stdin: SharedStdin | None, kept: bytearray) -> bool:
    """Read one answer to an ``-ok`` question off find's own input, as
    GNU's find reads it: a line from its buffered reader, which keeps
    what a read brought past the line for the next question and gives
    none of it back, so nothing after find reads it. A line starting
    ``y`` or ``Y`` agrees; any other line, the end of the input or an
    input find cannot read (``<&-``) declines.

    Args:
        stdin (SharedStdin | None): find's own input, None for none.
        kept (bytearray): what earlier reads brought past their line.
    """
    while b"\n" not in kept and stdin is not None:
        try:
            chunk = await anext(stdin)
        except StopAsyncIteration:
            break
        except BadDescriptorError as exc:
            logger.debug("find -ok cannot read its input: %s", exc)
            break
        kept.extend(chunk)
    line, _, rest = bytes(kept).partition(b"\n")
    kept[:] = rest
    return line[:1] in (b"y", b"Y")


async def _run_exec(
    execute_fn: ExecuteFn,
    session: SessionState | None,
    session_id: str,
    registry: MountRegistry,
    cwd: str,
    stat_path: StatPath | None,
    links: NamespaceReader | None,
    action: ExecAction,
    paths: list[str],
    stdin: ByteSource | None,
    where: str | None = None,
    utf8: bool = False,
    sink: JobConsole | None = None,
    processes: ProcessTable | None = None,
    closed: bool = False,
) -> IOResult:
    """Start one ``-exec`` invocation, its output passed on as the child
    writes it (``line_output``).

    A command that cannot be found is GNU's ``find: 'cmd': No such file
    or directory`` rather than the shell's ``command not found``, and
    counts as a failed run. That is decided by looking the head word up
    before the line runs (GNU fails in ``execvp``), never from the exit
    status: a program that exists and exits 127 keeps its own stderr and
    is just a failed run. The run is a process find forks, a child of
    find's own (``fork_command``), and one a signal ends is GNU's
    ``find: 'cmd' terminated by signal N``, a failed run too. The run's
    status, read once its stdout has ended, is the action's truth value.
    Once find's reader has left, the run goes on until a write of its
    own meets the closed pipe, as GNU's child does, and find waits for
    it.

    Args:
        execute_fn (ExecuteFn): runs a line in the session.
        session (SessionState | None): the shell find runs in, where the
            head is looked up; None outside one.
        session_id (str): the session the line runs under.
        registry (MountRegistry): where the head word is looked up.
        cwd (str): the session's working directory.
        stat_path (StatPath | None): dispatcher stat for a slash head.
        links (NamespaceReader | None): the session's links.
        action (ExecAction): the action.
        paths (list[str]): the match, or every match for a batched run.
        stdin (ByteSource | None): find's own input, one cursor shared
            by every child, or none at all for an ``-ok`` run; None keeps
            the ambient stdin.
        where (str | None): ``-execdir``'s directory as printed, which the
            run enters first; None runs where find does.
        utf8 (bool): the line runs under a UTF-8 locale.
        sink (JobConsole | None): where find's statement writes, which
            each run's stderr goes to in order with its stdout.
        processes (ProcessTable | None): the workspace's processes, which
            the run joins as a child of find's; None runs the line as
            find's own.
        closed (bool): find's reader has left, so the run writes into a
            pipe nobody reads: it runs to its end at once, and a write
            ends it as SIGPIPE would, or fails as its program says with
            SIGPIPE ignored.

    Returns:
        IOResult: the run. One its write into the pipe its reader left
        ended says so as any signal's end does; with SIGPIPE ignored the
        run says its own failure, and one that exits 141 on its own has
        failed, as any other status says.
    """
    # GNU substitutes the matches into the words and only then hands
    # them to execvp, so the head looked up is the substituted one:
    # `-exec {} \;` runs each match itself.
    words = exec_words(action, paths)
    head = words[0] if words else action.argv[0]
    here = cwd if where is None else resolve_path(where, cwd)
    answer = await program_head(
        head, session, registry, here, stat_path, links
    )
    if answer.failure is not None:
        failure = IOResult(
            exit_code=1,
            stderr=encode_text(
                f"find: {quote_arg(head, utf8)}: {answer.failure}\n"
            ),
        )
        return failure
    shadowed = answer.shadowed
    if answer.file is not None:
        # The file PATH found runs by its path, as execvp runs it.
        words = [ran_file(answer.file), *words[1:]]
    # A function or alias of the head's name is invisible to execvp, so
    # the line runs the program past it, as `command` does. The run is
    # marked a program run for the session, so a builtin that doubles
    # as a program answers as the program (`printf -v` is a format).
    line = ("command " if shadowed else "") + shell_join(words)
    if where is not None:
        line = f"cd -- {shell_join([where])} && {line}"
    context = get_current_evaluation()
    if (
        processes is None
        or session is None
        or context is None
        or context.session is not session
    ):
        # Without the workspace's processes there is none to fork from,
        # and find runs the line as its own.
        process = current_caller().process
        if process is not None:
            process.one_command = False
        context = None

    async def execute(relay: JobConsole) -> IOResult:
        token = (
            set_program_invocation(session) if session is not None else None
        )
        try:
            return await execute_fn(
                f"( {line} )", session_id=session_id, stdin=stdin, sink=relay
            )
        finally:
            if token is not None:
                reset_caller(token)

    async def run(relay: JobConsole) -> IOResult:
        if context is None or processes is None:
            return await execute(relay)
        held: list[IOResult] = []

        async def command(evaluation: EvaluationContext) -> int:
            token = set_program_invocation(evaluation.session)
            try:
                held.append(
                    await execute_fn(
                        f"( {line} )",
                        session_id=session_id,
                        stdin=stdin,
                        sink=relay,
                    )
                )
            finally:
                reset_caller(token)
            return held[0].exit_code

        try:
            code, signaled = await fork_command(
                context, processes, line, command, in_place=True
            )
        except BlockingIOError:
            return IOResult(exit_code=1, stderr=_CANNOT_FORK)
        io = held[0] if held else IOResult()
        io.exit_code = code
        if signaled is not None:
            io.stderr = await materialize(io.stderr) + encode_text(
                f"find: {quote_arg(head, utf8)} terminated by signal "
                f"{signaled}\n"
            )
        return io

    outside = None if session is None else outside_of(session, sink)
    if closed:
        pipe = PipeConsole(outside=outside)
        pipe.close_reader()
        io = await run(pipe)
        said = await pipe.snapshot(Channel.STDERR)
        io.stderr = said + await materialize(io.stderr) or None
        io.stdout = None
        return io
    stdout, io = line_output(run, sink=sink, stops=False, outside=outside)
    io.stdout = stdout
    return io


def _past_failure(
    chain: list[tuple[int, FindAction | None]], place: int
) -> int:
    """Where a row's chain takes up once the ``-delete`` at ``place`` has
    failed: past the ``ELSE_PLACE`` that names it, or the chain's end
    when the row reaches nothing more.

    Args:
        chain (list[tuple[int, FindAction | None]]): the row's steps.
        place (int): the place of the ``-delete`` that failed.
    """
    for at in range(len(chain) - 1):
        if chain[at][0] == find_types.ELSE_PLACE and chain[at + 1][0] == place:
            return at + 2
    return len(chain)


async def _delete_row(
    ps: PathSpec,
    vfs: Files | None,
    dispatch: DispatchFn | None,
    errors: list[bytes],
    stat_path: StatPath | None,
    registry: MountRegistry,
) -> bool:
    """Remove a matched entry through the dispatcher.

    The dispatcher owns admission, backend support, cache invalidation and
    namespace cleanup. A find action never resolves a shell command.

    Args:
        ps (PathSpec): the selected row, with its display spelling.
        vfs (Files | None): the namespace's link facts.
        dispatch (DispatchFn | None): the workspace dispatcher.
        errors (list[bytes]): receives a failure in find's voice.
        stat_path (StatPath | None): distinguishes files from directories.
        registry (MountRegistry): the mount table, which pins its roots.
    """
    links = link_view(vfs)
    path = ps.raw_path or ps.virtual
    if dispatch is None:
        errors.append(b"find: -delete requires an operation dispatcher\n")
        return False
    try:
        _check_unpinned(ps, registry)
        link = links is not None and links.stat_at(ps.virtual) is not None
        st = (
            await stat_path(ps) if not link and stat_path is not None else None
        )
        if not link and stat_path is not None and st is None:
            raise enoent(ps)
        op = (
            "rmdir"
            if st is not None and st.type == FileType.DIRECTORY
            else "unlink"
        )
        await dispatch(op, ps)
        return True
    except (OSError, ValueError) as exc:
        why = strerror_of(exc)
        errors.append(encode_text(f"find: cannot delete '{path}': {why}\n"))
        return False


async def _row_stat(
    ps: PathSpec,
    vfs: Files | None,
    stat_path: StatPath | None,
    errors: list[bytes],
    utf8: bool = False,
) -> FileStat | None:
    """The facts ``find -ls`` renders one accepted row from.

    They come from the two entry points the command boundary has: a symlink is
    namespace state no backend can see, so the link view answers for
    one (lstat, as GNU's ``-ls`` reports the link itself), and every
    other row is statted through the op dispatcher, which answers for a
    mount point and a namespace-only ancestor as well as a backend
    entry. A row that cannot be statted (the backend refuses it, or it
    is gone) is GNU's ``find: 'path': <reason>``; None with a line
    appended is the caller's signal to end the row's chain.

    Args:
        ps (PathSpec): the selected row, with its display spelling.
        vfs (Files | None): the name plane's facts, so a symlink
            row renders as the link.
        stat_path (StatPath | None): dispatcher stat; None outside a
            workspace, where no row can be rendered.
        errors (list[bytes]): where a failure's line is appended.
        utf8 (bool): the line runs under a UTF-8 locale.
    """
    links = link_view(vfs)
    shown = ps.raw_path or ps.virtual
    if stat_path is None:
        errors.append(
            encode_text(f"find: {quote_arg(shown, utf8)}: no stat function\n")
        )
        return None
    link = links.stat_at(ps.virtual) if links is not None else None
    try:
        st = link if link is not None else await stat_path(ps)
    except Exception as exc:
        if not is_entry_error(exc):
            raise
        # GNU words it with the errno text; a policy refusal carries its
        # reason there.
        why = (
            exc.strerror if isinstance(exc, OSError) else None
        ) or strerror_of(exc)
        errors.append(encode_text(f"find: {quote_arg(shown, utf8)}: {why}\n"))
        return None
    if st is None:
        missing = posix_phrase(FsCondition.ENOENT)
        errors.append(
            encode_text(f"find: {quote_arg(shown, utf8)}: {missing}\n")
        )
        return None
    return st


def _ls_row(
    ps: PathSpec, st: FileStat, identity: Identity | None, zone: tzinfo
) -> bytes:
    """Render one accepted row in ``find -ls``'s own layout.

    Args:
        ps (PathSpec): the selected row, with its display spelling.
        st (FileStat): the row's facts.
        identity (Identity | None): who the session is, for the owner
            and group columns.
        zone (tzinfo): the zone the session's ``TZ`` names, for the
            time column.
    """
    path = ps.raw_path or ps.virtual
    row = format_find_ls(replace(st, name=path), identity, zone)
    return encode_text(row + "\n")


async def _printf_row(
    engine: OpenStream,
    ps: PathSpec,
    start: PathSpec,
    st: FileStat | None,
    vfs: Files | None,
    identity: Identity | None,
) -> bytes:
    """Render one accepted row through a ``-printf`` format.

    A symlink row is the link itself, and ``%Y`` reads what it points at
    through the workspace, so a link into another mount classifies and a
    dangling one reads ``N``.

    Args:
        engine (OpenStream): the action's formatter.
        ps (PathSpec): the selected row, with its display spelling.
        start (PathSpec): the start point the row was found under, which
            ``%P`` and ``%d`` measure from.
        st (FileStat | None): the stat find holds for the row; None when
            the format names no stat directive.
        vfs (Files | None): the name plane's facts, for a symlink
            row's target.
        identity (Identity | None): who the session is, for the owner
            directives on an entry that reports no owner of its own.
    """
    links = link_view(vfs)
    target = (
        await links.target_stat(ps.virtual)
        if st is not None
        and links is not None
        and links.stat_at(ps.virtual) is not None
        else None
    )
    return await render_printf(
        engine, ps.raw_path or ps.virtual, start, st, target, identity
    )


def _reads_stat(action: FindAction) -> bool:
    """Whether an action reads the row's stat: ``-ls``, and a
    ``-printf`` whose format names a stat directive (%s %y %m %T ...).

    Args:
        action (FindAction): the action.
    """
    if isinstance(action, PrintfAction):
        return action.needs_stat
    return isinstance(action, RowAction) and action.kind == "ls"


def _tests_stat(expr: FindExpr) -> bool:
    """Whether the expression's tests made find stat every row it kept.

    The reference reads ``-name``, ``-path``, ``-regex``, ``-type`` and
    the access tests off the directory entry and access(2), and stats
    only for a test that needs the inode: a size or time window,
    ``-newer``, ``-empty``, ``-perm``, ``-links``, the owner tests,
    ``-lname`` and ``-xtype``.

    Args:
        expr (FindExpr): the parsed expression.
    """
    return (
        expr.min_size is not None
        or expr.max_size is not None
        or expr.mtime_min is not None
        or expr.mtime_max is not None
        or find_eval.tree_has_time(expr.tree)
        or find_eval.tree_has(
            expr.tree,
            (
                find_types.Size,
                find_types.Perm,
                find_types.Count,
                find_types.Owner,
                find_types.NoOwner,
                find_types.Lname,
                find_types.XType,
            ),
        )
        or expr.uses_empty
        or bool(expr.newer)
    )


def _has_actions(expr: FindExpr) -> bool:
    """Whether the actions differ from the implicit print.

    One explicit ``-print`` is exactly what the backend already
    rendered; two of them print every row twice, as GNU does.

    Args:
        expr (FindExpr): the parsed expression.
    """
    return len(expr.actions) > 1 or any(
        not (isinstance(a, RowAction) and a.kind == "print" and a.file is None)
        for a in expr.actions
    )


# The files -fprint names that are find's own streams, not files.
_STDOUT = "/dev/stdout"
_STDERR = "/dev/stderr"
_NULL = "/dev/null"
_STREAMS = (_STDOUT, _STDERR, _NULL)


def _file_spec(file: str, cwd: str) -> PathSpec:
    return replace(
        PathSpec.from_str_path(resolve_path(file, cwd)), raw_path=file
    )


async def open_find_files(
    expr: FindExpr, cwd: str, dispatch: DispatchFn | None
) -> bytes | None:
    """Create every file ``-fprint``, ``-fprint0`` and ``-fprintf`` name,
    empty, before the walk, as the reference opens them while it parses: a file
    no row reaches still exists, and one that cannot be created ends
    find before it walks.

    Args:
        expr (FindExpr): the parsed expression.
        cwd (str): where a relative file is resolved.
        dispatch (DispatchFn | None): the workspace dispatcher.

    Returns:
        The reference's line for the first file that cannot be created, None when
        every one was.
    """
    if dispatch is None:
        return None
    for file in expr.files:
        if resolve_path(file, cwd) in _STREAMS:
            continue
        try:
            await dispatch("write", _file_spec(file, cwd), data=b"")
        except (OSError, ValueError) as exc:
            return encode_text(
                f"find: {quote_arg(file, expr.utf8)}: {strerror_of(exc)}\n"
            )
    return None


# The words before find's start points that are not start points.
_LINK_OPTIONS = ("-P", "-H", "-L")
# Start point names find's grammar would read as the expression.
_GRAMMAR = ("!", "(", ")")


def _find_warnings(expr: FindExpr) -> str:
    return "".join(f"{line}\n" for line in expr.warnings)


async def run_listed_find(
    expr: FindExpr,
    words: list[str],
    cwd: str,
    dispatch: DispatchFn | None,
    execute_fn: ExecuteFn | None,
    session_id: str,
    stdin: ByteSource | None,
    sink: JobConsole | None = None,
) -> IOResult:
    """``find -files0-from LIST``: find over the start points a list of
    NUL-terminated names holds, ``-`` reading the list from stdin.

    The names become the line's start points, run as the line again, so
    each one routes to its mount as a typed operand does. A start point
    typed beside the list is refused, an empty name is refused by its
    place in the list while the others run, and an empty list walks
    nothing. A name the grammar would read as a test (``-x``, ``!``)
    is handed on as ``./-x``, which is the same file.

    Args:
        expr (FindExpr): the parsed expression.
        words (list[str]): the words after ``find``.
        cwd (str): where the list and the names are resolved.
        dispatch (DispatchFn | None): reads the list.
        execute_fn (ExecuteFn | None): runs the find over the names.
        session_id (str): the session the find runs under.
        stdin (ByteSource | None): find's input, the list under ``-``.
        sink (JobConsole | None): where find's statement writes, which
            each run's stderr goes to in order with its stdout.
    """
    # A nested find reports its own expression warnings. Only a list
    # that ends here needs to report them itself.
    source = "-" if expr.files0_from is None else expr.files0_from
    typed = [w for w in words[: expr.start] if w not in _LINK_OPTIONS]
    if typed:
        return IOResult(
            exit_code=1,
            stderr=encode_text(
                _find_warnings(expr)
                + f"find: extra operand {quote_arg(typed[0], expr.utf8)}\n"
                "find: file operands cannot be combined with -files0-from\n"
            ),
        )

    async def stream(_: PathSpec) -> AsyncIterator[bytes]:
        if source == "":
            raise enoent(_file_spec(source, cwd))
        if source == "-":
            data: ByteSource = stdin if stdin is not None else b""
        elif dispatch is None:
            raise enoent(_file_spec(source, cwd))
        else:
            data, _io = await dispatch(
                "read", _file_spec(source, cwd), stream=True
            )
        async for chunk in ensure_stream(data):
            yield chunk

    try:
        names = await listed_names(_file_spec(source, cwd), stream)
    except (OSError, ValueError) as exc:
        return IOResult(
            exit_code=1,
            stderr=encode_text(
                _find_warnings(expr)
                + f"find: cannot open {quote_arg(source, expr.utf8)} for "
                f"reading: {strerror_of(exc)}\n"
            ),
        )
    label = "(standard input)" if source == "-" else source
    refused = "".join(
        f"find: {quote_arg(label, expr.utf8)}:{at + 1}: "
        "invalid zero-length file name\n"
        for at, name in enumerate(names)
        if not name
    )
    starts = [
        "./" + name if name.startswith("-") or name in _GRAMMAR else name
        for name in names
        if name
    ]
    if not starts or execute_fn is None:
        opened = await open_find_files(expr, cwd, dispatch)
        return IOResult(
            exit_code=1 if refused or opened else 0,
            stderr=opened or encode_text(_find_warnings(expr) + refused),
        )
    dropped = {at + step for at in expr.files0_at for step in (0, 1)}
    rest = [
        word
        for at, word in enumerate(words[expr.start :])
        if at not in dropped
    ]
    line = shell_join(["find", *words[: expr.start], *starts, *rest])
    given = None if source == "-" else stdin

    async def run(relay: JobConsole) -> IOResult:
        assert execute_fn is not None
        return await execute_fn(
            line, session_id=session_id, stdin=given, sink=relay
        )

    session = current_caller().session
    status = 1 if refused else 0
    if refused and sink is not None:
        await sink.emit(Channel.STDERR, encode_text(refused))
        refused = ""
    # The line is find itself: one that runs commands goes on past a reader
    # that left, as the walk's own output decides (``_apply_find_actions``).
    stdout, io = line_output(
        run,
        status,
        sink,
        stops=not expr.execs,
        outside=None if session is None else outside_of(session, sink),
    )
    io.stdout = stdout
    io.stderr = encode_text(refused) or None
    return io


def _check_unpinned(path: PathSpec, registry: MountRegistry) -> None:
    """Refuse a row the mount table pins, as the kernel refuses its rmdir.

    A mount point is busy, and a directory holding one is never empty,
    even once ``-delete`` has removed everything else under it
    (coreutils' find over a tmpfs). Ancestors use the raw mount table
    like ``is_mount_root``: an ungranted mount still pins its ancestors
    in the namespace.

    Args:
        path (PathSpec): the selected row.
        registry (MountRegistry): the mount table.
    """
    virtual = path.virtual
    if registry.is_mount_root(virtual):
        raise ebusy(path)
    if registry.descendant_mounts(virtual):
        raise enotempty(path)


async def _write_files(
    sinks: dict[str, list[bytes]],
    cwd: str,
    dispatch: DispatchFn | None,
    moved: bool,
    utf8: bool = False,
) -> bytes:
    """Write what ``-fprint``, ``-fprint0``, ``-fprintf`` and ``-fls``
    collected, each file once.

    Args:
        sinks (dict[str, list[bytes]]): each file's rows, in order.
        cwd (str): where a relative file is resolved.
        dispatch (DispatchFn | None): the workspace dispatcher.
        moved (bool): an ``-exec`` child ran, which may have moved or
            removed a file.
        utf8 (bool): the line runs under a UTF-8 locale.

    Returns:
        find's line for each file it could not write, empty when every
        one was written.
    """
    failed: list[bytes] = []
    for file, rows in sinks.items():
        if resolve_path(file, cwd) in _STREAMS or dispatch is None:
            continue
        spec = _file_spec(file, cwd)
        if moved:
            # The reference writes to the file it opened, wherever a
            # child moves it; a workspace has no open file to follow,
            # so a file a child moved or removed is not made again.
            try:
                await dispatch("stat", spec)
            except (OSError, ValueError) as exc:
                logger.debug("find: %s is gone, rows dropped: %s", file, exc)
                continue
        try:
            await dispatch("write", spec, data=b"".join(rows))
        except (OSError, ValueError) as exc:
            failed.append(
                encode_text(
                    f"find: {quote_arg(file, utf8)}: {strerror_of(exc)}\n"
                )
            )
    return b"".join(failed)


def _refuse(io: IOResult, line: bytes) -> None:
    """End find on a line its actions cannot run under, with exit 1 over
    a selection's 0 and no rows.

    Args:
        io (IOResult): the selection's result, amended in place.
        line (bytes): find's line.
    """
    io.add_stderr(line)
    if io.exit_code == 0:
        io.exit_code = 1


async def _apply_find_actions(
    stdout: ByteSource | None,
    io: IOResult,
    expr: FindExpr,
    registry: MountRegistry,
    cwd: str,
    *,
    execute_fn: ExecuteFn | None = None,
    session_id: str = "",
    vfs: Files | None = None,
    stat_path: StatPath | None = None,
    dispatch: DispatchFn | None = None,
    identity: Identity | None = None,
    stdin: ByteSource | None = None,
    starts: list[PathSpec] | None = None,
    sink: JobConsole | None = None,
    processes: ProcessTable | None = None,
) -> ByteSource | None:
    """Apply find's actions (-exec / -delete / -print0 / -ls / -printf)
    to its rows.

    Per-VFS find handlers only emit matched paths, each with the
    places of the actions its evaluation reached. This dispatcher layer
    reads the actions off the expression and applies to each match the
    ones it reached, in the order it reached them, the way GNU's
    evaluation runs: each per-match ``-exec`` runs in turn and the first that
    fails ends the chain for that match, so a later ``-print`` (or
    ``-ls``, ``-print0``, ``-printf``, ``-delete``) sees only the
    matches every earlier ``-exec`` accepted (``-exec grep -q x {} ";"
    -print``), and ``-exec echo {} ";" -print -exec echo again {} ";"``
    alternates the three per match. A batched ``-exec ... {} +``
    collects the match at its position and runs its batch once the
    command line is full, an ``-execdir`` batch also once a row from
    another directory comes, ahead of that row's actions, and what is left
    after the walk; a match too long for an empty batch ends find there
    with exit 1, the batches still pending unrun (a command whose own
    words fill the line is refused as the line is parsed, before any
    walk); an ``-ok`` or ``-okdir`` asks on stderr before each run
    (``ok_prompt``), reads the answer off find's own input
    (``ok_answer``) and runs only on a yes, with no standard input of its
    own, a no being false as a failing run is; a failing batch is find's
    exit 1, as is a row it could not delete, list or stat for a
    ``-printf``, and either ends that row's chain; a failing per-match run
    is not, and neither is a command that cannot be found, which GNU
    reports per match and carries on from with exit 0. An action other
    than ``-print`` suppresses the implicit print.
    ``-delete`` runs at its position, so a later ``-exec`` sees the row
    gone, and a row it cannot delete gets GNU's line and find's exit 1:
    the ``-delete`` is false, so the row goes on to what its evaluation
    reached past that failure (after the ``ELSE_PLACE`` that names the
    ``-delete``), the next ``-o`` term's actions, or ends there; a
    second ``-delete`` of a row the first removed fails so. ``-ls``
    renders the stat find already holds,
    as GNU's does: GNU stats a start point when it opens the walk and any
    other row only when a test needs it (``-size``, ``-mtime``, ``-newer``,
    ``-empty``; ``-name`` and ``-type`` read the directory entry), so
    ``find d/f -delete -ls`` and ``find d -size -1k -delete -ls`` list
    the row they removed and exit 0, while ``find d -type f -delete
    -ls`` reports it gone and exits 1; ``-printf`` reads the same stat
    when its format names a stat directive. ``starts`` names the
    operands that rule reads. ``-delete`` also turns on ``-depth``,
    which orders every directory after its contents, the only order a
    tree can be removed in; ``-depth`` alone reorders the implicit print
    the same way, and
    both order one start point's walk at a time: GNU walks each start
    point to completion before the next, so ``find b a -depth`` prints
    ``b/x b a/y a`` and ``find d d/sub -depth`` finishes ``d`` before
    it begins ``d/sub`` again, which is why each row names the start
    point it was found under; ``-printf``'s ``%P`` and ``%d`` measure a
    row from that start point.

    The actions run as the rows are read. A child's output passes on as
    the child writes it. A reader that stops early stops a find that runs
    no command there, so no later action runs, as ``cat a b | head -n1``
    never opens ``b``; one that runs commands goes on as GNU's does: each
    later child that writes dies of SIGPIPE, which find reports, and
    find's own next flush ends it. What the actions say goes on stderr as
    they say it, before the output that follows it, a child's after its
    own output; what ``-fprint`` and its kind collected is written once,
    when the stream ends.

    Args:
        stdout (ByteSource | None): display output from find.
        io (IOResult): the selection's result, whose ``records`` are the
            matches before rendering, each with the start point it was
            found under, in operand order; a selection that streams
            settles them as its rows drain, so they are read after.
        expr (FindExpr): the expression, parsed once for the line.
        registry (MountRegistry): used to route per-match dispatch.
        cwd (str): cwd forwarded to per-match sub-dispatch.
        execute_fn (ExecuteFn | None): runs an ``-exec`` line in the
            session; None outside a workspace, where ``-exec`` is
            refused.
        session_id (str): the session the ``-exec`` lines run under.
        vfs (Files | None): the name plane's facts, threaded into
            the -ls sub-dispatch so a namespace-only row (a mount point,
            a symlink) renders the way ``ls -l`` renders it.
        stat_path (StatPath | None): dispatcher stat, threaded with it
            and used to find a slash-carrying ``-exec`` head.
        dispatch (DispatchFn | None): removes matched rows through the
            dispatcher, which owns admission and cleanup.
        identity (Identity | None): who the session is, for the owner
            and group columns of ``-ls``.
        stdin (ByteSource | None): find's own input, which its ``-exec``
            children share as one cursor, as GNU's do (a pipe feeds one
            reader, and a child that never reads leaves it for the next),
            and which ``-ok`` reads its answers from;
            None keeps the ambient stdin for every child.
        starts (list[PathSpec] | None): the start operands, whose rows
            GNU statted when it opened the walk; None or empty means the
            working directory.

    Returns:
        The rows to print: the selection's own when no action rewrites
        them, else a stream the actions run in as it is read. ``io``
        takes the expression's warnings first, then what the actions say,
        and the status they impose (1 over a selection's 0) as the stream
        ends (``IOResult.output``).
        sink (JobConsole | None): where find's statement writes, which
            each run's stderr goes to in order with its stdout.
        processes (ProcessTable | None): the workspace's processes, which
            each ``-exec`` run joins as a child of find's.
    """
    warned = encode_text(_find_warnings(expr))
    reorders = expr.depth_first
    if stdout is None or not (_has_actions(expr) or reorders):
        if warned:
            io.stderr = warned + await materialize(io.stderr)
        return stdout
    # Only the rows act; the lines the selection rendered are not kept.
    await drain(stdout)
    io.stderr = warned + await materialize(io.stderr) or None
    if sink is not None and expr.execs and io.stderr:
        # The walk ended before any -exec runs, so what it said goes out
        # first, ahead of the runs that now write to the sink as they go.
        await sink.emit(Channel.STDERR, io.stderr)
        io.stderr = None
    records = io.records
    if expr.execs and execute_fn is None:
        _refuse(io, b"find: -exec: no shell to run the command\n")
        return None
    if records is None:
        _refuse(io, b"find: actions require structured matches\n")
        return None
    # The rows are the actions' alone from here, each let go once it acted.
    io.records = None
    # The rows arrive in operand order, each naming the start point it was
    # found under; with no operand that is the working directory, which
    # prints as `.`.
    cwd_start = PathSpec(virtual=cwd, directory=cwd, vfs_path="", raw_path=".")
    if reorders:
        records.sort(
            key=lambda r: (
                r.run,
                depth_first_order(r.path.raw_path or r.path.virtual),
            )
        )
    matches: list[PathRecord | None] = list(records)
    records.clear()
    # An expression with no action of its own prints, which is the one
    # implicit action -depth reorders.
    actions = (
        expr.actions[: expr.reached] if expr.actions else [RowAction("print")]
    )
    caller = current_caller()
    session = get_current_session()
    zone = zone_from_env(
        env_snapshot(session) if session is not None else None
    )
    once = SharedStdin(stdin) if stdin is not None else None
    links = reader_of(vfs) if vfs is not None else None
    kept = bytearray()
    batches: dict[int, tuple[str | None, list[str], int]] = {}
    # A batched -exec runs once its words fill one command line, as the
    # reference's do; one whose own words do not fit was refused as the
    # line was parsed.
    width = exec_width(session)
    in_dirs = {
        position
        for position, action in enumerate(actions)
        if isinstance(action, ExecAction) and action.batch and action.in_dir
    }
    sinks: dict[str, list[bytes]] = {file: [] for file in expr.files}
    held: list[tuple[Channel, list[bytes]]] = []
    errors: list[bytes] = []
    stats = any(_reads_stat(a) for a in actions)
    statted = _tests_stat(expr)
    start_virtuals = {s.virtual for s in starts} if starts else {cwd}
    formatters = {
        position: compile_printf(action.parts)
        for position, action in enumerate(actions)
        if isinstance(action, PrintfAction)
    }
    io.output = state = OutputState()
    size = 0
    failed = False
    walked = False
    # Once the reader leaves, a find that runs commands goes on as GNU's
    # does (``output``): each later run writes into the closed pipe, and
    # find's own next flush ends it (``died``), before a run, as its
    # output fills or at its end, as GNU's buffered stdout does. So does
    # a first flush nobody reads any more (``refused``).
    left = False
    died = False
    refused = False
    closing: asyncio.Task[None] | None = None

    def route(file: str | None) -> Channel | list[bytes]:
        if file is None:
            return Channel.STDOUT
        where = resolve_path(file, cwd)
        if where == _STDOUT:
            return Channel.STDOUT
        if where == _STDERR:
            return Channel.STDERR
        return sinks[file]

    def put(target: Channel | list[bytes], data: bytes) -> None:
        nonlocal size
        if isinstance(target, list):
            target.append(data)
            return
        if not data:
            return
        if target is Channel.STDOUT:
            size += len(data)
        if held and held[-1][0] is target:
            held[-1][1].append(data)
        else:
            held.append((target, [data]))

    def heard() -> None:
        for line in errors:
            put(Channel.STDERR, line)
        errors.clear()

    async def flushed() -> AsyncGenerator[bytes, None]:
        nonlocal size, refused
        size = 0
        # An entry leaves ``held`` only once delivered, so the stderr
        # queued behind a write find dies of still reaches it
        # (``finalize``), as GNU's flushes its -fprintf files first.
        while held:
            channel, parts = held.pop(0)
            if channel is not Channel.STDERR:
                refused = caller.enclosing is not None and (
                    caller.enclosing.unread(Channel.STDOUT)
                )
                yield b"".join(parts)
                refused = False
            elif sink is not None and expr.execs:
                await sink.emit(Channel.STDERR, b"".join(parts))
            else:
                io.add_stderr(b"".join(parts))

    async def ran(run: IOResult) -> AsyncGenerator[bytes, None]:
        try:
            if run.stdout is not None:
                async for chunk in ensure_stream(run.stdout):
                    yield chunk
                    if left:
                        break
        finally:
            await close_quietly(run.stdout)
            put(Channel.STDERR, await materialize(run.stderr))

    async def batch(position: int) -> AsyncGenerator[bytes, None]:
        nonlocal failed
        where, paths, _ = batches.pop(position)
        action = actions[position]
        assert isinstance(action, ExecAction) and execute_fn is not None
        # What find printed goes out before the run starts, as GNU's
        # flushes its output before a fork.
        async with aclosing(flushed()) as rows:
            async for chunk in rows:
                yield chunk
        run = await _run_exec(
            execute_fn,
            session,
            session_id,
            registry,
            cwd,
            stat_path,
            links,
            action,
            paths,
            once,
            where,
            expr.utf8,
            sink,
            processes,
            closed=left,
        )
        try:
            async with aclosing(ran(run)) as output:
                async for chunk in output:
                    yield chunk
        finally:
            # A batch the reader cut short died of SIGPIPE, which fails
            # find as any failing batch does.
            failed = failed or run.exit_code != 0

    async def walk() -> AsyncGenerator[bytes, None]:
        nonlocal failed, walked
        walked = True
        stopped = False
        for row, record in enumerate(matches):
            if record is None:
                continue
            matches[row] = None
            match, places = record.path, record.actions
            start = (
                starts[record.run]
                if starts and record.run < len(starts)
                else cwd_start
            )
            path = match.raw_path or match.virtual
            if in_dirs:
                # The reference runs a directory's -execdir batch as its
                # walk leaves the directory, ahead of the next row's
                # actions.
                here = exec_dir(path)[0]
                for position in sorted(in_dirs & batches.keys()):
                    if batches[position][0] != here:
                        async with aclosing(batch(position)) as output:
                            async for chunk in output:
                                yield chunk
            # A row runs the actions its evaluation reached; one that
            # names none (the implicit print, a row from outside a walk)
            # runs them all. A place below zero is no action: QUIT_PLACE
            # and ELSE_PLACE mark where the row quits or ends.
            chain: list[tuple[int, FindAction | None]] = (
                list(enumerate(actions))
                if places is None
                else [
                    (place, actions[place] if place >= 0 else None)
                    for place in places
                    if place < len(actions)
                ]
            )
            at = 0
            # A -quit after a command run for the row or a -delete is
            # reached only once each has succeeded, which ends the rows
            # here.
            quits = whole = False
            # The stat -ls and -printf render is the one find already holds,
            # taken before any action of the chain can remove the row; a row
            # it never statted is looked up by the first action that reads
            # it, and held from there, as GNU stats a row once.
            known = (
                await _row_stat(match, vfs, stat_path, [], expr.utf8)
                if stats and (statted or match.virtual in start_virtuals)
                else None
            )
            while at < len(chain):
                position, action = chain[at]
                at += 1
                if action is None:
                    if position == find_types.QUIT_PLACE:
                        quits = True
                        continue
                    # What follows is for a -delete that failed.
                    whole = True
                    break
                if isinstance(action, ExecAction):
                    where, arg = (
                        exec_dir(path) if action.in_dir else (None, path)
                    )
                    if action.batch:
                        # -execdir batches the rows of one directory that
                        # arrive together, as the reference's runs end where
                        # its walk leaves a directory, and a batch runs once
                        # its command line is full.
                        word = len(encode_text(arg)) + 1
                        pending = batches.get(position)
                        if pending is None:
                            if _command_bytes(action) + word > width:
                                # A match too long for an empty batch ends
                                # find there, the batches still pending
                                # unrun.
                                put(Channel.STDERR, _CANNOT_FIT)
                                failed = stopped = True
                                break
                        elif (
                            pending[0] == where and pending[2] + word <= width
                        ):
                            _, args, used = pending
                            args.append(arg)
                            batches[position] = (where, args, used + word)
                            continue
                        else:
                            # A full batch runs, and the match starts the
                            # next one even past the line, as the
                            # reference's does.
                            async with aclosing(batch(position)) as output:
                                async for chunk in output:
                                    yield chunk
                        batches[position] = (
                            where,
                            [arg],
                            _command_bytes(action) + word,
                        )
                        continue
                    assert execute_fn is not None
                    if action.ask:
                        put(Channel.STDERR, ok_prompt(action, path))
                    # What find printed goes out before the run starts, as
                    # GNU's flushes its output before a fork.
                    async with aclosing(flushed()) as rows:
                        async for chunk in rows:
                            yield chunk
                    if action.ask and not await ok_answer(once, kept):
                        break
                    run = await _run_exec(
                        execute_fn,
                        session,
                        session_id,
                        registry,
                        cwd,
                        stat_path,
                        links,
                        action,
                        [arg],
                        UnreadableInput(closed=True) if action.ask else once,
                        where,
                        expr.utf8,
                        sink,
                        processes,
                        closed=left,
                    )
                    async with aclosing(ran(run)) as output:
                        async for chunk in output:
                            yield chunk
                    if run.exit_code != 0:
                        break
                elif _reads_stat(action):
                    if known is None:
                        known = await _row_stat(
                            match, vfs, stat_path, errors, expr.utf8
                        )
                        heard()
                    if known is None:
                        # A row -ls or -printf cannot stat is false, so the
                        # chain ends for it, as GNU's does.
                        failed = True
                        break
                    put(
                        route(action.file),
                        await _printf_row(
                            formatters[position],
                            match,
                            start,
                            known,
                            vfs,
                            identity,
                        )
                        if isinstance(action, PrintfAction)
                        else _ls_row(match, known, identity, zone),
                    )
                elif isinstance(action, PrintfAction):
                    put(
                        route(action.file),
                        await _printf_row(
                            formatters[position],
                            match,
                            start,
                            None,
                            vfs,
                            identity,
                        ),
                    )
                elif action.kind == "delete":
                    deleted = await _delete_row(
                        match, vfs, dispatch, errors, stat_path, registry
                    )
                    heard()
                    if not deleted:
                        failed = True
                        # A -delete that fails is false, and the row goes
                        # on to what its evaluation reached past that.
                        at = _past_failure(chain, position)
                else:
                    put(
                        route(action.file),
                        encode_text(path)
                        + (b"\x00" if action.kind == "print0" else b"\n"),
                    )
            else:
                whole = True
            if stopped:
                break
            if size >= CHUNK_SIZE:
                async with aclosing(flushed()) as rows:
                    async for chunk in rows:
                        yield chunk
            if quits and whole:
                break
        for position in [] if stopped else sorted(batches):
            async with aclosing(batch(position)) as output:
                async for chunk in output:
                    yield chunk
        async with aclosing(flushed()) as rows:
            async for chunk in rows:
                yield chunk

    async def finalize() -> None:
        nonlocal failed
        try:
            for engine in formatters.values():
                await close_stream(engine)
            if walked:
                unwritten = await _write_files(
                    sinks, cwd, dispatch, bool(expr.execs), expr.utf8
                )
                put(Channel.STDERR, unwritten)
                failed = failed or bool(unwritten)
            for channel, parts in held:
                if channel is Channel.STDERR:
                    io.add_stderr(b"".join(parts))
            held.clear()
        finally:
            broken = (
                broken_pipe(["find"], session)
                if died and session is not None
                else None
            )
            if broken is not None:
                said, io.exit_code = broken
                io.add_stderr(said)
            elif died:
                io.exit_code = SIGPIPE_STATUS
            elif failed and io.exit_code == 0:
                io.exit_code = 1
            state.finish()

    async def close() -> None:
        nonlocal closing
        if closing is None:
            # A cancel of who closes a find that goes on lands here, and a
            # task that had not begun would end without finishing `state`.
            closing = asyncio.Task(
                finalize(),
                loop=asyncio.get_running_loop(),
                eager_start=bool(expr.execs),
            )
        await closing

    async def output() -> AsyncIterator[bytes]:
        nonlocal left, died
        try:
            async with aclosing(walk()) as rows:
                async for chunk in rows:
                    if left:
                        # find's own write meets the pipe its reader left.
                        died = True
                        break
                    reader = asyncio.current_task()
                    try:
                        yield chunk
                    except GeneratorExit:
                        # A reader that was stopped did not leave.
                        if not expr.execs or (reader and reader.cancelling()):
                            raise
                        left = True
                        if refused:
                            died = True
                            break
        finally:
            await close()

    if expr.execs:
        # A run's command writes on its own time, and once the reader
        # leaves the runs are the ones a write kills, not find.
        io.closed_stdout = ClosedPipe()
    return OutputStream(
        with_caller(output(), caller),
        close,
        paced=bool(expr.execs),
        runs_on=bool(expr.execs),
    )
