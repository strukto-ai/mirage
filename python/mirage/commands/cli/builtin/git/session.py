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
import errno
from collections.abc import Awaitable, Callable
from contextvars import ContextVar
from dataclasses import replace
from weakref import WeakValueDictionary

from dulwich.refs import DictRefsContainer

from mirage.commands.cli.builtin.git.constants import GIT_DIR
from mirage.commands.cli.builtin.git.discover import (
    discover,
    require_directory,
)
from mirage.commands.cli.builtin.git.errors import (
    GitError,
    IndexLockError,
    NotARepositoryError,
    NotAWorkTreeError,
    UnwritableOutputError,
)
from mirage.commands.cli.builtin.git.io import stat_of
from mirage.commands.cli.builtin.git.objects import load_object_store
from mirage.commands.cli.builtin.git.repo import (
    Repo,
    config_values,
    open_repo,
)
from mirage.commands.cli.builtin.git.types import ReadOnlyRefusal, RepoLocation
from mirage.commands.cli.builtin.git.util import (
    check_color,
    command_line_config,
    fatal,
    git_bool,
    require_vfs,
    start_point,
)
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.types import Context
from mirage.core.api.base import BackendClient
from mirage.errors.constants import FsCondition
from mirage.errors.fs import fs_strerror, posix_phrase
from mirage.io.types import ByteSource, IOResult, Rows, RowT, materialize
from mirage.shell.bytes import encode_text
from mirage.types import FileType, PathSpec
from mirage.workspace.files import Files, reader_of

# The ambiguity warnings the running invocation collects, None when
# nothing collects them.
AMBIGUOUS: ContextVar[list[str] | None] = ContextVar("AMBIGUOUS", default=None)
# The repository the running invocation opened, for the refusal a
# read-only mount gets in git's words.
LOCATIONS: ContextVar[RepoLocation | None] = ContextVar(
    "LOCATIONS", default=None
)
# The lock of each repository that a verb is changing (``alone``), by the loop
# it runs on, which an asyncio lock belongs to, and where its bytes live.
# Nothing keeps one past the verbs that hold or await it.
CHANGING: WeakValueDictionary[
    tuple[asyncio.AbstractEventLoop, str], asyncio.Lock
] = WeakValueDictionary()


def index_locked(
    texts: list[str], ctx: Context, location: RepoLocation | None
) -> GitError:
    """The refusal of every verb whose first write is the index's.

    Args:
        texts (list[str]): the line's operands.
        ctx (Context): the line's context.
        location (RepoLocation | None): the repository it opened.
    """
    return IndexLockError(
        location.gitdir.virtual if location is not None else ".git"
    )


def git_would_refuse(
    ctx: Context, location: RepoLocation | None, path: str | None
) -> bool:
    """Whether a write a read-only mount refused is one git is refused
    first, on the lock in its own directory.

    git takes that lock before it touches anything else, so a refused
    write on the mount holding the git directory, or before any
    repository was opened (clone and init make their directory first),
    is git's lock refusal. One elsewhere, a work tree on a read-only
    mount of its own, is not, and keeps its own error.

    Args:
        ctx (Context): the line's context, whose files hold the mounts.
        location (RepoLocation | None): the repository it opened.
        path (str | None): where the refused write went.
    """
    if location is None or not path:
        return True
    vfs = ctx.vfs
    root = (
        vfs.mount_of(location.commondir) if vfs is not None else None
    ) or "/"
    return any(
        path == base or path.startswith(f"{base.rstrip('/')}/")
        for base in (root, location.gitdir.virtual)
    )


async def without_repository(
    ctx: Context, fl: FlagView
) -> tuple[Repo, RepoLocation]:
    """A repository with nothing in it where the line runs, for a verb git
    runs outside any: what ``-c`` set is all its config.

    Args:
        ctx (Context): the line's context.
        fl (FlagView): its options.
    """
    vfs = require_vfs(ctx)
    start = start_point(fl)
    gitdir = start.join(GIT_DIR)
    location = RepoLocation(
        gitdir=gitdir,
        commondir=gitdir,
        worktree=start,
        mount_root=start,
        overrides=command_line_config(ctx),
    )
    store = await load_object_store(vfs, gitdir)
    loop = asyncio.get_running_loop()
    repo = Repo(store, DictRefsContainer({}), vfs, location, loop, None)
    return repo, location


async def _unopened(vfs: Files, start: str, word: str) -> FsCondition | None:
    """What keeps a file from being opened for writing before any mount is
    asked, as Linux answers: a folder on the way that is missing or is no
    folder, or a name that can only be a folder's.

    Args:
        vfs (Files): the session's files.
        start (str): absolute virtual path git is running in.
        word (str): the file, named from there.
    """
    if not word:
        return FsCondition.ENOENT
    name = word.rstrip("/")
    *folders, last = name.split("/")
    at = "/" if word.startswith("/") else ""
    for folder in filter(None, folders):
        at += folder
        info = await stat_of(vfs, PathSpec.from_str_path(at, cwd=start))
        if info is None:
            return FsCondition.ENOENT
        if info.type is not FileType.DIRECTORY:
            return FsCondition.ENOTDIR
        at += "/"
    return FsCondition.EISDIR if name != word or last in (".", "..") else None


async def _write_output(
    ctx: Context, location: RepoLocation | None, word: str, data: bytes
) -> None:
    """Write what a verb would print to the file ``--output`` names, which
    git names from the top of the work tree (git 2.50.1).

    Args:
        ctx (Context): the line's context.
        location (RepoLocation | None): the repository the verb opened.
        word (str): the file, as typed.
        data (bytes): the verb's output.

    Raises:
        UnwritableOutputError: the file cannot be written.
    """
    vfs = require_vfs(ctx)
    start = start_point(FlagView(ctx.flags)).virtual
    if location is not None and location.prefix and word[:1] != "/":
        start, word = location.worktree.virtual, location.prefix + word
    refused = await _unopened(vfs, start, word)
    if refused is not None:
        raise UnwritableOutputError(word, posix_phrase(refused))
    target = PathSpec.from_str_path(word, cwd=start)
    try:
        await vfs.write(target, data)
    except OSError as exc:
        raise UnwritableOutputError(
            word, fs_strerror(exc) or str(exc)
        ) from exc


def diverting(
    fn: Callable[
        [BackendClient, list[PathSpec], list[str], Context],
        Awaitable[tuple[ByteSource | None, IOResult]],
    ],
) -> Callable[
    [BackendClient, list[PathSpec], list[str], Context],
    Awaitable[tuple[ByteSource | None, IOResult]],
]:
    """A diff verb whose ``--output`` writes a file in place of printing.

    What the file holds is what the session would have been shown, so it is
    written once the command boundary has dropped the rows it hides.

    Args:
        fn: the verb.
    """

    async def run(
        client: BackendClient,
        paths: list[PathSpec],
        texts: list[str],
        ctx: Context,
    ) -> tuple[ByteSource | None, IOResult]:
        out, io = await fn(client, paths, texts, ctx)
        word = FlagView(ctx.flags).as_str("output")
        if word is None:
            return out, io
        # Read now: rows are rendered once the verb is done with it.
        location = LOCATIONS.get()
        rows = io.rows
        if rows is None:
            await _write_output(ctx, location, word, await materialize(out))
            return None, io

        async def render(shown: list[RowT]) -> ByteSource | None:
            try:
                data = await materialize(await rows.render(shown))
                await _write_output(ctx, location, word, data)
            except GitError as exc:
                _, failed = fatal(exc)
                io.exit_code, io.stderr = failed.exit_code, failed.stderr
            return None

        io.rows = Rows(rows.items, render)
        return None, io

    return run


def verb(
    fn: Callable[
        [BackendClient, list[PathSpec], list[str], Context],
        Awaitable[tuple[ByteSource | None, IOResult]],
    ],
    refused: ReadOnlyRefusal | None = None,
) -> Callable[
    [BackendClient, list[PathSpec], list[str], Context],
    Awaitable[tuple[ByteSource | None, IOResult]],
]:
    """A git verb whose fatal errors are rendered as git renders them,
    whose ``refname is ambiguous`` warnings reach stderr, and whose
    refusal by a read-only mount is in git's words.

    Every ``GitError`` a verb raises is rendered here (``fatal``), so no
    verb catches one to render it. git prints the warning where it
    resolves the name, ahead of anything the verb says after; each
    invocation gets a list of its own here, resolution adds to it, and
    the lines go in front of the verb's own stderr. A write a read-only
    mount turns down fails before anything is written, so the verb's own
    refusal stands in for it: git's lock on the index or on the ref it
    was about to write.

    Args:
        fn: the verb.
        refused (ReadOnlyRefusal | None): the refusal git gives the verb
            on a read-only filesystem, None for a verb that only reads.
    """

    async def run(
        client: BackendClient,
        paths: list[PathSpec],
        texts: list[str],
        ctx: Context,
    ) -> tuple[ByteSource | None, IOResult]:
        lines: list[str] = []
        warned = AMBIGUOUS.set(lines)
        placed = LOCATIONS.set(None)
        try:
            try:
                check_color(FlagView(ctx.flags))
                out, io = await fn(client, paths, texts, ctx)
            except GitError as exc:
                out, io = fatal(exc)
            except OSError as exc:
                location = LOCATIONS.get()
                if (
                    refused is None
                    or exc.errno != errno.EROFS
                    or not git_would_refuse(ctx, location, exc.filename)
                ):
                    raise
                out, io = fatal(refused(texts, ctx, location))
        finally:
            AMBIGUOUS.reset(warned)
            LOCATIONS.reset(placed)
        if lines:
            io.stderr = encode_text("".join(lines)) + await materialize(
                io.stderr
            )
        return out, io

    return run


def alone(
    fn: Callable[
        [BackendClient, list[PathSpec], list[str], Context],
        Awaitable[tuple[ByteSource | None, IOResult]],
    ],
) -> Callable[
    [BackendClient, list[PathSpec], list[str], Context],
    Awaitable[tuple[ByteSource | None, IOResult]],
]:
    """A verb that changes the index or the commit HEAD is at, one at a
    time in a repository: one run beside it waits, and starts from what it
    left. git holds the index's lock for as long, and refuses the other.

    Args:
        fn: the verb, run inside ``verb``.
    """

    async def run(
        client: BackendClient,
        paths: list[PathSpec],
        texts: list[str],
        ctx: Context,
    ) -> tuple[ByteSource | None, IOResult]:
        location = await inside(ctx, FlagView(ctx.flags))
        if location is None or ctx.vfs is None:
            return await fn(client, paths, texts, ctx)
        LOCATIONS.set(location)
        at = reader_of(ctx.vfs).storage_key(location.commondir.virtual)
        key = asyncio.get_running_loop(), at
        async with CHANGING.setdefault(key, asyncio.Lock()):
            return await fn(client, paths, texts, ctx)

    return run


async def opened(
    ctx: Context, fl: FlagView, work_tree: bool = False
) -> tuple[Repo, RepoLocation]:
    """Discover and open the repository a verb was invoked against.

    Every verb starts the same way: honor ``-C``, walk up to the mount
    root looking for a ``.git``, then pull the object database across
    the dispatcher. Kept in one place so a new verb inherits the
    discovery rules rather than restating them, and so the refusal a
    verb owes outside a workspace is written once.

    The mount root is the session's files' ``mount_of``, the same
    answer a runtime's guest gets.

    Args:
        ctx (Context): the line's context, one field per state plane.
        fl (FlagView): the leaf's flag bag, read for ``-C``,
            ``--git-dir`` and ``--work-tree``.
        work_tree (bool): the verb reads or writes working files, so
            there must be a work tree to enter, as git's
            ``NEED_WORK_TREE`` asks.

    Raises:
        NotAWorkTreeError: no files are wired, or ``work_tree`` and there
            is none to enter.
    """
    location, ambiguous = await prepared(ctx, fl, work_tree)
    return await open_repo(require_vfs(ctx), location, ambiguous), location


async def prepared(
    ctx: Context, fl: FlagView, work_tree: bool = False
) -> tuple[RepoLocation, list[str] | None]:
    """Check the invocation before reading any objects or refs.

    Args:
        ctx (Context): the line's context.
        fl (FlagView): repository-selection flags.
        work_tree (bool): whether this verb needs a work tree.
    """
    location = LOCATIONS.get() or await located(ctx, fl)
    vfs = ctx.vfs
    assert vfs is not None
    LOCATIONS.set(location)
    if work_tree:
        await require_work_tree(vfs, location)
    # Discovery read the config file's core.bare. git reads what -c says of
    # it too, whatever the verb, and dies at a value it cannot read.
    typed = [
        encode_text("true" if value is None else value)
        for name, value in location.overrides
        if name == "core.bare"
    ]
    git_bool(typed, "core.bare", False)
    warn = git_bool(
        await config_values(vfs, location, b"core", b"warnambiguousrefs"),
        "core.warnambiguousrefs",
        True,
    )
    return location, AMBIGUOUS.get() if warn else None


async def require_work_tree(vfs: Files, location: RepoLocation) -> None:
    """Refuse, in git's words, a line with no work tree to enter.

    Asked by every verb that reads or writes working files.

    Args:
        vfs (Files): the session's files.
        location (RepoLocation): the discovered repository.

    Raises:
        NotAWorkTreeError: the line has no work tree, or the one it names
            is not a directory.
    """
    if location.no_work_tree:
        raise NotAWorkTreeError()
    await require_directory(vfs, location)


async def inside(ctx: Context, fl: FlagView) -> RepoLocation | None:
    """The repository the line runs in, None outside one.

    Args:
        ctx (Context): the line's context.
        fl (FlagView): parsed flags.
    """
    try:
        return await located(ctx, fl)
    except NotARepositoryError:
        return None


async def located(ctx: Context, fl: FlagView) -> RepoLocation:
    """Locate a repository without opening potentially damaged objects.

    Args:
        ctx (Context): the line's context, whose files git reads.
        fl (FlagView): repository-selection flags.
    """
    vfs = require_vfs(ctx)
    overrides = command_line_config(ctx)
    chosen = fl.as_path("work_tree")
    gitdir = fl.as_path("git_dir")
    location = await discover(vfs, start_point(fl), gitdir, chosen)
    return replace(location, vfs=vfs, overrides=overrides)
