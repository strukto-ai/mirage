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

from collections.abc import Awaitable, Callable, Sequence

from mirage.runtime.types import DispatchFn
from mirage.shell.join import shell_join
from mirage.shell.voice import shell_voice
from mirage.types import FileType
from mirage.utils.path import resolve_path
from mirage.workspace.dispatcher.reader import NamespaceReader
from mirage.workspace.executor.builtins.shared import (
    builtin_usage,
    fail,
    written,
)
from mirage.workspace.executor.builtins.types import BuiltinCall, Result
from mirage.workspace.lookup.constants import PROGRAM_LOOKUPS
from mirage.workspace.lookup.machine.answers import machine_answers
from mirage.workspace.lookup.search import (
    hashing,
    remembered,
    search_path,
    searches_path,
    stat_by,
)
from mirage.workspace.mount import MountRegistry
from mirage.workspace.session import SessionState
from mirage.workspace.session.session import HashedCommand
from mirage.workspace.session.state import visible_env

OPTIONS = "dlprt"


def _options(
    args: Sequence[str],
) -> tuple[str, str | None, list[str], Result | None]:
    """``hash``'s option letters, the ``-p`` pathname, the names and its
    refusal, None for none: bash's getopt, where ``-p`` takes the rest
    of its word or the next one.

    Args:
        args (Sequence[str]): the words after ``hash``.
    """
    letters: list[str] = []
    path: str | None = None
    at = 0
    while at < len(args):
        word = args[at]
        if word == "--":
            at += 1
            break
        if not (word.startswith("-") and len(word) > 1):
            break
        for i, letter in enumerate(word[1:], 1):
            if letter not in OPTIONS:
                return "", None, [], _refusal(f"-{letter}: invalid option")
            if letter != "p":
                letters.append(letter)
                continue
            if word[i + 1 :]:
                path = word[i + 1 :]
            elif at + 1 < len(args):
                at += 1
                path = args[at]
            else:
                return (
                    "",
                    None,
                    [],
                    _refusal("-p: option requires an argument"),
                )
            break
        at += 1
    return "".join(letters), path, list(args[at:]), None


def _refusal(why: str) -> Result:
    """``hash``'s refusal of its options, with its usage line.

    Args:
        why (str): what is wrong, after ``hash:``.
    """
    return fail(
        "hash", f"{shell_voice()}hash: {why}\n{builtin_usage('hash')}", 2
    )


async def _is_directory(
    path: str, session: SessionState, dispatch: DispatchFn
) -> bool:
    """Whether ``hash -p``'s pathname names a directory, which bash will
    not remember a command at.

    Args:
        path (str): the pathname as typed.
        session (SessionState): the session (cwd).
        dispatch (DispatchFn): op dispatcher.
    """
    found = await stat_by(dispatch)(resolve_path(path, session.cwd))
    return found is not None and found.type is FileType.DIRECTORY


def _listing(session: SessionState, reusable: bool) -> list[tuple[bool, str]]:
    """The table as bash prints it: each command's hits and file under a
    header, or as ``hash -p`` lines to read back under ``-l``.

    bash prints its table in the order of its own buckets; Mirage prints
    the names in the order the shell remembered them.

    Args:
        session (SessionState): the session holding the table.
        reusable (bool): ``-l``.
    """
    table = session.command_hash
    if reusable:
        return [
            (
                False,
                f"{shell_join(('builtin', 'hash', '-p', entry.path, name))}\n",
            )
            for name, entry in table.items()
        ]
    if not table:
        return [(False, "hash: hash table empty\n")]
    return [(False, "hits\tcommand\n")] + [
        (False, f"{entry.hits:4d}\t{entry.path}\n") for entry in table.values()
    ]


async def handle_hash(
    args: list[str],
    session: SessionState,
    registry: MountRegistry,
    dispatch: DispatchFn,
    links: NamespaceReader | None,
    on_machine: Callable[[str], Awaitable[bool]] | None = None,
) -> Result:
    """Run the ``hash`` builtin (``hash [-lr] [-p pathname] [-dt]
    [name ...]``): bash's table of where each command name was found on
    PATH, which the shell runs again from there without searching.

    ``-r`` forgets every name first. Each NAME is forgotten, searched
    on PATH and remembered with no hits yet, a function or builtin
    passed over and a name nothing on PATH runs refused; ``-p`` remembers NAME at the
    pathname instead, unchecked but for a directory. ``-d`` forgets each
    NAME and ``-t`` prints its file (with the name, for several), each
    look-up a hit. With no NAME the table prints, as ``hash -p`` lines
    under ``-l``. A miss warns and exits 1, a bad option exits 2. While
    hashing is off (``set +h``) every use is refused and exits 1.
    Pinned against bash 5.2 on debian:stable-slim.

    A name PATH holds no file for in the workspace, which a machine runs
    from its own PATH, is found where that machine finds it
    (``on_machine``) and left out of the table, the machine searching
    for it each run.

    Args:
        args (list[str]): the words after ``hash``.
        session (SessionState): the session holding the table.
        registry (MountRegistry): mount registry (the ``/usr/bin`` view).
        dispatch (DispatchFn): op dispatcher, which stats PATH's files.
        links (NamespaceReader | None): the session's links.
        on_machine (Callable[[str], Awaitable[bool]] | None): whether
            the machine that runs a name finds it; None for none.
    """
    voice = f"{shell_voice()}hash:"
    if not hashing(session):
        return fail("hash", f"{voice} hashing disabled\n")
    letters, path, names, refused = _options(args)
    if refused is not None:
        return refused
    session.sync_hash()
    if "r" in letters:
        session.command_hash.clear()
    if path is not None and names:
        if await _is_directory(path, session, dispatch):
            return fail("hash", f"{voice} {path}: Is a directory\n")
        for name in names:
            session.command_hash[name] = HashedCommand(path)
        return written("hash", [])
    asked = "".join(letter for letter in letters if letter in "dt")
    if asked and not names:
        return fail(
            "hash", f"{voice} -{asked[-1]}: option requires an argument\n"
        )
    if not names:
        if "r" in letters:
            return written("hash", [])
        return written("hash", _listing(session, "l" in letters))
    pieces: list[tuple[bool, str]] = []
    code = 0
    table = session.command_hash
    stat = stat_by(dispatch)
    for name in names:
        if "d" in asked and name in table:
            del table[name]
            continue
        if asked:
            file = (
                None
                if "d" in asked
                else await remembered(name, session, registry, stat, links)
            )
            if file is None:
                pieces.append((True, f"{voice} {name}: not found\n"))
                code = 1
                continue
            line = f"{name}\t{file.path}" if len(names) > 1 else file.path
            pieces.append((False, f"{line}\n"))
        elif "/" in name or not searches_path(name, session, registry):
            continue
        else:
            table.pop(name, None)
            found = await search_path(
                name,
                session,
                registry,
                stat,
                links,
                visible_env(session).get("PATH"),
            )
            if found and found[0].executable:
                table[name] = HashedCommand(
                    found[0].path, past_dot=found[0].past_dot
                )
            elif (
                not found and on_machine is not None and await on_machine(name)
            ):
                continue
            else:
                pieces.append((True, f"{voice} {name}: not found\n"))
                code = 1
    return written("hash", pieces, code)


async def hash_builtin(call: BuiltinCall) -> Result:
    """The ``hash`` arm.

    Args:
        call (BuiltinCall): the invocation.
    """
    session = call.context.session
    links = call.namespace.session_links(session)

    async def on_machine(name: str) -> bool:
        answers = await machine_answers(
            "command",
            "v",
            [name],
            PROGRAM_LOOKUPS["command", "-v"],
            False,
            session,
            call.registry,
            links,
            call.context.frame.routing,
        )
        answer = answers.get(name)
        return answer is not None and answer.found

    return await handle_hash(
        list(call.argv.args),
        session,
        call.registry,
        call.dispatch,
        links,
        on_machine,
    )
