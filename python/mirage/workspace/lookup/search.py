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
from dataclasses import replace

from mirage.context.constants import ENOENT_REASON
from mirage.context.session_context import (
    is_program_invocation,
    takes_pinned_head,
)
from mirage.errors.constants import FS_ERRORS
from mirage.errors.types import NoMountError
from mirage.runtime.types import DispatchFn, RouteDecision, RuntimeIdentity
from mirage.shell.constants import (
    BIN_PREFIX,
    SET_OPTION_DEFAULTS,
    STANDARD_PATH,
)
from mirage.types import FileStat, FileType, PathSpec, WritePolicy
from mirage.utils.errors import CycleError
from mirage.utils.key_prefix import mount_key
from mirage.utils.path import norm, resolve_path
from mirage.vfs.machine.machine import MachineVFS
from mirage.vfs.ram.ram import RAMVFS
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


def executable(row: FileStat) -> bool:
    """Whether the loader runs a file: a regular file carrying an execute
    bit, any of the three. A directory, a pipe or a device never runs; a
    file whose backend keeps no mode shows ``644`` and has no bit until
    ``chmod`` gives it one.

    Args:
        row (FileStat): the file as the session stats it.
    """
    return (
        row.type is FileType.FILE
        and row.mode is not None
        and bool(row.mode & EXECUTE_BITS)
    )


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


def hashing(session: SessionState) -> bool:
    """Whether the shell remembers where it found commands: bash's
    ``hashall``, on until ``set +h`` turns it off.

    Args:
        session (SessionState): the shell.
    """
    return session.shell_options.get("hashall", SET_OPTION_DEFAULTS["hashall"])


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
    so there every name is searched.

    Args:
        name (str): the command word.
        session (SessionState): the session it runs in.
        registry (MountRegistry): mount registry (command registration).
        routing (RouteDecision | None): the line's placement.
    """
    if not name or "/" in name or name in KEYWORDS:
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

    Each entry is a directory, a relative one read from the working
    directory and an empty one the working directory itself, spelled
    ``./name``. A PATH empty or unset searches the working directory
    under the bare name. A directory that does not open, or that holds a
    directory or nothing under the name, is passed over. Where no file
    may run, the first one without an execute bit is the answer, which
    then does not run. A file found in an entry after one for the
    working directory is marked ``past_dot``.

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
    past_dot = False
    for entry in path.split(":") if path else [None]:
        spelled = name if entry is None else _spelled(entry, name)
        file = await _file_at(spelled, session, registry, stat, links)
        if file is not None and past_dot:
            file = replace(file, past_dot=True)
        past_dot = past_dot or (
            entry is not None and (not entry or entry.rstrip("/") == ".")
        )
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


def _spelled(entry: str, name: str) -> str:
    """A name under one PATH entry, as bash spells it: ``./name`` for
    an empty entry, the working directory.

    Args:
        entry (str): the PATH entry.
        name (str): the command word.
    """
    return f"{entry.rstrip('/')}/{name}" if entry else f"./{name}"


async def _file_at(
    spelled: str,
    session: SessionState,
    registry: MountRegistry,
    stat: StatPath,
    links: NamespaceReader | None,
    pinned: bool = False,
) -> FoundFile | None:
    """The file one PATH entry holds under the name, None for none.

    A file runs when it carries an execute bit. One whose mount keeps no
    mode reads as ``ls -l`` and ``test -x`` read it, 644, so it runs
    from PATH once ``chmod +x`` gives it a mode. An entry a machine
    answers for holds nothing here, its own mount or one the
    ``/usr/bin`` view shows (``/usr/bin/vendor``): the machine searches
    its own PATH for the programs it runs, and asking it would wake it
    for a name Mirage answers from ``/usr/bin``. A file the shell's
    table names (``hash -p ./tool t``), or one a link of Mirage's own
    leads to (``/workspace/bin/hello -> /opt/tools/hello.sh``), is the
    user's own pick, and is read wherever it lies.

    Args:
        spelled (str): the entry and the name, as the search spells it.
        session (SessionState): the session (cwd, its programs).
        registry (MountRegistry): mount registry (the ``/usr/bin`` view).
        stat (StatPath): stats the file as the session sees it.
        links (NamespaceReader | None): the session's links.
        pinned (bool): a file the shell's table names, read on a
            machine too.
    """
    target = resolve_path(spelled, session.cwd)
    held = _followed(target, links)
    if held is None:
        return None
    # /usr/bin holds Mirage's own programs, and no other file: a machine's
    # program shown beneath it is that machine's to search.
    if posixpath.dirname(held) == BIN_PREFIX:
        name = posixpath.basename(held)
        if program(name, session, registry) is None:
            return None
        return FoundFile(spelled, program=name)
    mount = registry.mount_holding(held)
    if mount is None:
        return None
    if not pinned and held == target and isinstance(mount.vfs, MachineVFS):
        return None
    # Most of PATH's directories hold nothing, which RAM says at once; a
    # command's own staged files are not in it yet.
    if (
        type(mount.vfs) is RAMVFS
        and mount.write is not WritePolicy.STAGED
        and norm(mount_key(held, mount.prefix.rstrip("/")))
        not in mount.vfs.client.store.files
    ):
        return None
    found = await stat(target)
    if found is None or found.type is not FileType.FILE:
        return None
    return FoundFile(spelled, executable=executable(found))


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


async def remembered(
    name: str,
    session: SessionState,
    registry: MountRegistry,
    stat: StatPath,
    links: NamespaceReader | None,
) -> FoundFile | None:
    """Where the shell's table sends ``name``, each look-up counted as a
    hit; None when it holds nothing for the name, or nothing that runs
    where the shell now is, which the caller searches PATH for again.

    bash runs a remembered file again without searching, the file gone
    or not, and looks afresh in three places. A file it found through an
    entry for the working directory (``./tool``) is read from there each
    time, and answers nothing once none runs there. Any other relative
    file (``hash -p bin/tool``) runs from the working directory
    (``./bin/tool``) while one runs there, else as remembered. One found
    in an entry after one for the working directory gives way to
    ``./name`` while the working directory holds one that runs. Nothing
    is remembered while hashing is off (``set +h``).

    Args:
        name (str): the command word.
        session (SessionState): the shell (its table, cwd).
        registry (MountRegistry): mount registry.
        stat (StatPath): stats each file as the session sees it.
        links (NamespaceReader | None): the session's links.
    """
    hashed = session.command_hash.get(name) if hashing(session) else None
    if hashed is None:
        return None
    session.command_hash[name] = replace(hashed, hits=hashed.hits + 1)
    path = hashed.path
    if path.startswith("./") and "/" not in path[2:]:
        file = await _file_at(path, session, registry, stat, links, True)
        return file if file is not None and file.executable else None
    here: str | None = None
    if not posixpath.isabs(path):
        here = None if path.startswith("./") else f"./{path}"
    elif hashed.past_dot:
        here = f"./{name}"
    if here is not None:
        pinned = not posixpath.isabs(path)
        file = await _file_at(here, session, registry, stat, links, pinned)
        if file is not None and file.executable:
            return file
    return FoundFile(path, program=_program_at(path, session, registry, links))


def _program_at(
    path: str,
    session: SessionState,
    registry: MountRegistry,
    links: NamespaceReader | None,
) -> str | None:
    """The name of Mirage's own program a remembered file is, under
    ``/usr/bin``; None for a file of the workspace.

    Args:
        path (str): the file as the table holds it.
        session (SessionState): the session (cwd, its programs).
        registry (MountRegistry): mount registry.
        links (NamespaceReader | None): the session's links.
    """
    held = _followed(resolve_path(path, session.cwd), links)
    if held is None or posixpath.dirname(held) != BIN_PREFIX:
        return None
    name = posixpath.basename(held)
    return name if program(name, session, registry) is not None else None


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
    program of that name found where PATH reaches ``/usr/bin``, a head
    a run already chose (``pin_head``), or a name nothing on PATH holds
    that a machine may still run, or holds only a file that may not run
    while a machine takes the name. A name a machine takes by name
    (``@python`` takes ``python3``) is the machine's to search for on
    its own PATH, so a PATH without ``/usr/bin`` leaves it to the
    machine. A file that is Mirage's program under another name
    (``hash -p /usr/bin/printf p``) runs by its path.

    The shell remembers where it found a name (``hash``, while hashing
    is on) and runs it from there again (``remembered``). A command
    whose prefix sets PATH (``PATH=/opt tool``) is searched on that PATH
    and remembered nowhere, as is a PATH empty or unset, and a line a
    program runs is searched by that program, past the shell's table,
    on the PATH it was handed: the one the environment exports, or the
    standard one (``/bin:/usr/bin``, glibc's) where it exports none, as
    a session's own PATH is held unexported.

    Args:
        name (str): the command word.
        session (SessionState): the session it runs in.
        registry (MountRegistry): mount registry.
        stat (StatPath): stats each file as the session sees it.
        links (NamespaceReader | None): the session's links.
        routing (RouteDecision | None): the line's placement.
        prefix_path (str | None): the PATH the command's prefix sets;
            None for the session's own.
        shell (bool): the shell running a command, which passes over
            its functions and builtins; False for its ``exec`` and for
            ``execvp`` (``find -exec``), which search every name.
        environ (bool): search the PATH the environment exports, as a
            program that execs the name does (``env``, ``find -exec``);
            False reads the shell's own PATH and its table, as a line a
            program runs does not.
    """
    if takes_pinned_head(name):
        return None
    if shell and not searches_path(name, session, registry, routing):
        return None
    if not name or "/" in name:
        return None
    session.sync_hash()
    environ = environ or is_program_invocation(session)
    remember = prefix_path is None and not environ
    if remember:
        hashed = await remembered(name, session, registry, stat, links)
        if hashed is not None:
            return None if hashed.program == name else hashed
    if prefix_path is not None:
        path: str | None = prefix_path
    elif environ:
        path = env_snapshot(session).get("PATH", STANDARD_PATH)
    else:
        path = visible_env(session).get("PATH")
    found = await search_path(name, session, registry, stat, links, path)
    if not found:
        bindings = (
            registry.runtime_bindings if routing is None else routing.bindings
        )
        if name in bindings and (
            lookup(name, session, registry, routing) is Consumer.EXTERNAL
        ):
            return None
        if program(name, session, registry) is not None:
            return OffPath.MISSING
        return None
    file = found[0]
    if not file.executable and lookup(name, session, registry, routing) is (
        Consumer.EXTERNAL
    ):
        return None
    if remember and path and file.executable and hashing(session):
        session.command_hash[name] = HashedCommand(file.path, 1, file.past_dot)
    return None if file.program == name else file


async def exec_failure(
    name: str,
    session: SessionState,
    registry: MountRegistry,
    stat: StatPath,
    links: NamespaceReader | None,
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
        links (NamespaceReader | None): the session's links.
    """
    if "/" in name:
        return None
    found = await on_path(
        name, session, registry, stat, links, shell=False, environ=True
    )
    if isinstance(found, FoundFile):
        return None if found.executable else "Permission denied"
    if found is OffPath.MISSING or not execs(name, session, registry):
        return ENOENT_REASON
    return None
