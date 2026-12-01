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

import logging
import posixpath

from mirage.context.session_context import (
    ENOENT_REASON,
    is_program_invocation,
)
from mirage.errors.constants import FS_ERRORS
from mirage.errors.types import NoMountError
from mirage.runtime.types import DispatchFn, RouteDecision, RuntimeIdentity
from mirage.shell.constants import BIN_PREFIX, STANDARD_PATH
from mirage.types import FileStat, FileType, PathSpec
from mirage.utils.path import CycleError, resolve_path
from mirage.view.types import StatPath
from mirage.workspace.dispatcher.reader import NamespaceReader
from mirage.workspace.lookup.constants import BASH_BUILTINS, KEYWORDS
from mirage.workspace.lookup.lookup import (
    execs,
    lookup,
    program,
)
from mirage.workspace.lookup.types import Consumer, FoundFile, OffPath
from mirage.workspace.mount import MountRegistry
from mirage.workspace.session import SessionState
from mirage.workspace.session.session import HashedCommand
from mirage.workspace.session.state import env_snapshot, visible_env

logger = logging.getLogger(__name__)

EXECUTE_BITS = 0o111


def stat_by(dispatch: DispatchFn) -> StatPath:
    """A stat through the op dispatcher, as the session sees each path,
    answering None for a path that does not open.

    Args:
        dispatch (DispatchFn): op dispatcher.
    """

    async def stat(path: str | PathSpec) -> FileStat | None:
        target = path.virtual if isinstance(path, PathSpec) else path
        directory = target[: target.rfind("/") + 1] or "/"
        try:
            found, _ = await dispatch(
                "stat",
                PathSpec(
                    virtual=target,
                    directory=directory,
                    vfs_path="",
                    resolved=True,
                ),
            )
        except FS_ERRORS + (CycleError,) as exc:
            logger.debug("%s does not open: %s", target, exc)
            return None
        except NoMountError as exc:
            logger.debug("%s is under no mount: %s", target, exc)
            return None
        return found if isinstance(found, FileStat) else None

    return stat


def searches_path(
    name: str,
    session: SessionState,
    registry: MountRegistry,
    routing: RouteDecision[RuntimeIdentity] | None = None,
) -> bool:
    """Whether bash's command search on PATH decides what runs ``name``.

    bash runs a function or one of its own builtins by name and looks
    every other word without a slash up on PATH. A line a program runs
    (``env``, ``xargs``) finds no function or builtin of the shell's,
    so there every name is searched. A name of several words (an
    installed CLI's ``gws docs get``) is Mirage's own and is not.

    Args:
        name (str): the command word.
        session (SessionState): the session it runs in.
        registry (MountRegistry): mount registry (command registration).
        routing (RouteDecision | None): the line's placement.
    """
    if not name or "/" in name or " " in name or name in KEYWORDS:
        return False
    if is_program_invocation(session):
        return True
    consumer = lookup(name, session, registry, routing)
    if consumer is Consumer.FUNCTION:
        return False
    return not (consumer is Consumer.SESSION and name in BASH_BUILTINS)


async def search_path(
    name: str,
    session: SessionState,
    registry: MountRegistry,
    stat: StatPath,
    links: NamespaceReader | None,
    path: str | None,
    every: bool = False,
) -> list[FoundFile]:
    """The files bash's command search finds for ``name`` on ``path``,
    in PATH order: the first that may run, or each of them with
    ``every`` (``type -a``).

    Each entry is a directory: an empty one, or PATH unset, is the
    working directory, and a relative one is read from it. A directory
    that does not open, or that holds a directory or nothing under the
    name, is passed over. Where no file may run, the first one without
    an execute bit is the answer, which then does not run.

    Args:
        name (str): the command word.
        session (SessionState): the session (cwd, its programs).
        registry (MountRegistry): mount registry (the ``/usr/bin`` view).
        stat (StatPath): stats each file as the session sees it.
        links (NamespaceReader | None): the session's links, followed to
            a file.
        path (str | None): the PATH searched; None when it is unset.
        every (bool): each file that may run rather than the first.
    """
    found: list[FoundFile] = []
    denied: FoundFile | None = None
    for entry in [""] if path is None else path.split(":"):
        spelled = f"{entry.rstrip('/')}/{name}" if entry else name
        file = await _file_at(spelled, session, registry, stat, links)
        if file is None:
            continue
        if not file.executable:
            denied = denied or file
            continue
        found.append(file)
        if not every:
            break
    if not found and denied is not None and not every:
        return [denied]
    return found


async def _file_at(
    spelled: str,
    session: SessionState,
    registry: MountRegistry,
    stat: StatPath,
    links: NamespaceReader | None,
) -> FoundFile | None:
    """The file one PATH entry holds under the name, None for none.

    Args:
        spelled (str): the entry and the name, as the search spells it.
        session (SessionState): the session (cwd, its programs).
        registry (MountRegistry): mount registry (the ``/usr/bin`` view).
        stat (StatPath): stats the file as the session sees it.
        links (NamespaceReader | None): the session's links.
    """
    target = resolve_path(spelled, session.cwd)
    held = _followed(target, links)
    if held is None:
        return None
    # /usr/bin holds Mirage's own programs, and no other file: a machine's
    # program shown beneath it is that machine's to search.
    if posixpath.dirname(held) == BIN_PREFIX:
        if program(posixpath.basename(held), session, registry) is None:
            return None
        return FoundFile(spelled, program=True)
    if registry.try_mount_for(held) is None:
        return None
    found = await stat(target)
    if found is None or found.type is not FileType.FILE:
        return None
    return FoundFile(
        spelled,
        executable=found.mode is not None and bool(found.mode & EXECUTE_BITS),
    )


def _followed(target: str, links: NamespaceReader | None) -> str | None:
    """A path with the session's links followed, None for a link loop.

    Args:
        target (str): the absolute path.
        links (NamespaceReader | None): the session's links.
    """
    if links is None:
        return target
    try:
        return links.follow(target)
    except CycleError as exc:
        logger.debug("a link loop on PATH holds no program: %s", exc)
        return None


def _is_program_file(
    path: str,
    session: SessionState,
    registry: MountRegistry,
    links: NamespaceReader | None,
) -> bool:
    """Whether a remembered file is one of Mirage's own programs, under
    ``/usr/bin``, which Mirage's layers run.

    Args:
        path (str): the file as the search spelled it.
        session (SessionState): the session (cwd, its programs).
        registry (MountRegistry): mount registry.
        links (NamespaceReader | None): the session's links.
    """
    held = _followed(resolve_path(path, session.cwd), links)
    return (
        held is not None
        and posixpath.dirname(held) == BIN_PREFIX
        and program(posixpath.basename(held), session, registry) is not None
    )


async def on_path(
    name: str,
    session: SessionState,
    registry: MountRegistry,
    stat: StatPath,
    links: NamespaceReader | None,
    routing: RouteDecision[RuntimeIdentity] | None = None,
    prefix_path: str | None = None,
    shell: bool = True,
    environ: bool = False,
) -> FoundFile | OffPath | None:
    """What the command search answers for a word about to run: a file
    in the workspace, which runs as its path would, or
    ``OffPath.MISSING`` for a name only Mirage's own programs answer to
    while PATH reaches none of them (``PATH=/opt grep``). None leaves
    the name to Mirage's layers: a function or builtin, Mirage's own
    program found where PATH reaches ``/usr/bin``, or a name nothing on
    PATH holds that a machine may still run.

    The shell remembers where it found a name (``hash``) and runs it
    from there again without searching, the file gone or not, counting
    each time. A command whose prefix sets PATH (``PATH=/opt tool``) is
    searched on that PATH and remembered nowhere, and a line a program
    runs is searched by that program, past the shell's table, on the PATH
    it was handed: the one the environment exports, or the standard one
    (``/bin:/usr/bin``, glibc's) where it exports none, as a session's
    own PATH is held unexported.

    Args:
        name (str): the command word.
        session (SessionState): the session it runs in.
        registry (MountRegistry): mount registry.
        stat (StatPath): stats each file as the session sees it.
        links (NamespaceReader | None): the session's links.
        routing (RouteDecision | None): the line's placement.
        prefix_path (str | None): the PATH the command's prefix sets;
            None for the session's own.
        shell (bool): the shell's own search, which passes over its
            functions and builtins and keeps its table; False for
            ``execvp``'s (``exec``, ``find -exec``), which searches
            every name and keeps nothing.
        environ (bool): search the PATH the environment exports, as a
            program that execs the name does (``env``, ``find -exec``);
            False reads the shell's own PATH, as a line a program runs
            does not.
    """
    if shell and not searches_path(name, session, registry, routing):
        return None
    if not name or "/" in name:
        return None
    session.sync_hash()
    environ = environ or is_program_invocation(session)
    remember = shell and prefix_path is None and not environ
    hashed = session.command_hash.get(name) if remember else None
    if hashed is not None:
        session.command_hash[name] = HashedCommand(
            hashed.path, hashed.hits + 1
        )
        if _is_program_file(hashed.path, session, registry, links):
            return None
        return FoundFile(hashed.path)
    if prefix_path is not None:
        path: str | None = prefix_path
    elif environ:
        path = env_snapshot(session).get("PATH", STANDARD_PATH)
    else:
        path = visible_env(session).get("PATH")
    found = await search_path(name, session, registry, stat, links, path)
    if not found:
        if program(name, session, registry) is not None:
            return OffPath.MISSING
        return None
    file = found[0]
    if remember and file.executable:
        session.command_hash[name] = HashedCommand(file.path, 1)
    return None if file.program else file


async def exec_failure(
    name: str,
    session: SessionState,
    registry: MountRegistry,
    stat: StatPath,
) -> str | None:
    """Why a program that execs a name (``xargs``, ``timeout``,
    ``nohup``) cannot run it, in ``execvp``'s words, None when it runs.

    PATH is searched as ``execvp`` searches it, the one the environment
    exports: a file without an execute bit is ``Permission denied``, and
    a name PATH reaches none of Mirage's programs for is ``No such file
    or directory``. A name PATH holds no file for is left to what Mirage
    runs by name (``execs``). A word with a slash is the caller's to
    stat.

    Args:
        name (str): the command word.
        session (SessionState): the session it would run in.
        registry (MountRegistry): mount registry.
        stat (StatPath): stats each file as the session sees it.
    """
    if "/" in name:
        return None
    found = await on_path(
        name, session, registry, stat, None, shell=False, environ=True
    )
    if isinstance(found, FoundFile):
        return None if found.executable else "Permission denied"
    if found is OffPath.MISSING or not execs(name, session, registry):
        return ENOENT_REASON
    return None
