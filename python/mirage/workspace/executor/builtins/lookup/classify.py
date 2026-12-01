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

from collections.abc import Sequence

from mirage.runtime.types import DispatchFn
from mirage.shell.constants import BIN_PREFIX
from mirage.shell.printer import stored_function_text
from mirage.utils.path import resolve_path
from mirage.workspace.dispatcher.reader import NamespaceReader
from mirage.workspace.executor.builtins.alias.alias import (
    aliases_on,
    body_alias_values,
)
from mirage.workspace.executor.builtins.lookup.constants import DESCRIPTIONS
from mirage.workspace.executor.builtins.lookup.types import NameKind, OnPath
from mirage.workspace.lookup import Consumer, lookup_all, program
from mirage.workspace.lookup.constants import BASH_BUILTINS, KEYWORDS
from mirage.workspace.lookup.lookup import lookup
from mirage.workspace.lookup.search import (
    remembered,
    search_path,
    searches_path,
    stat_by,
)
from mirage.workspace.mount import MountRegistry
from mirage.workspace.session import SessionState
from mirage.workspace.session.state import visible_env


def _kind(consumer: Consumer, name: str) -> NameKind:
    """The kind one layer reports a name as.

    A function is a function and one of bash's own builtins is a
    builtin; every other layer runs a program, whose file is the
    name's under ``/usr/bin``.

    Args:
        consumer (Consumer): the layer holding the name.
        name (str): the operand word.
    """
    if consumer is Consumer.FUNCTION:
        return NameKind.FUNCTION
    if consumer is Consumer.SESSION and name in BASH_BUILTINS:
        return NameKind.BUILTIN
    return NameKind.FILE


def classify(
    name: str,
    session: SessionState,
    registry: MountRegistry,
    has_file: bool | None = None,
) -> NameKind | None:
    """Classify the name as the layer that would run it, None if none does.

    A layer that would run a program reports one only where the name
    has a file (``program``): a word only the external fallback capture
    takes still runs, but is not found, as bash reports a name its
    ``command_not_found_handle`` would take.

    Args:
        name (str): the operand word.
        session (SessionState): shell session (function table).
        registry (MountRegistry): mount registry.
        has_file (bool | None): whether PATH holds a file for the name,
            as the search answered; None reads Mirage's own programs.
    """
    if name in session.aliases and aliases_on(session):
        return NameKind.ALIAS
    if name in KEYWORDS:
        return NameKind.KEYWORD
    if has_file is None:
        has_file = program(name, session, registry) is not None
    consumer = lookup(name, session, registry)
    if consumer is Consumer.UNKNOWN:
        return NameKind.FILE if has_file else None
    kind = _kind(consumer, name)
    if kind is NameKind.FILE and not has_file:
        return None
    return kind


def classify_all(
    name: str,
    session: SessionState,
    registry: MountRegistry,
    has_file: bool | None = None,
) -> list[NameKind]:
    """Classify every layer holding the name, most-preferred first.

    A reserved word goes first and does not end the walk: bash prints
    both lines when a function shares a keyword's name (pinned:
    ``function time { :; }; type -a time`` prints the keyword line then
    the function line). mirage's parser is looser than bash's about
    reserved words as function names, so the shadow is reachable here
    for any of them, and hiding it would leave ``type -a`` claiming a
    keyword while the line runs the function.

    Duplicate kinds are dropped, since the kinds are coarser than the
    layers: a program both a mount and a CLI answer for is one file.
    A builtin that is a program too ends with that file's line, as
    bash's ``type -a echo`` does after its builtin line. A file is
    reported only where ``program`` finds one, so a layer the name
    runs from without a file (the external fallback, a mount command
    under a shell-only builtin) prints no line.

    Args:
        name (str): the operand word.
        session (SessionState): shell session (function table).
        registry (MountRegistry): mount registry.
        has_file (bool | None): whether PATH holds a file for the name,
            as the search answered; None reads Mirage's own programs.
    """
    # An alias is reported first, and only while `expand_aliases` is on,
    # as bash does: with it off (bash -c's default) `type` and `command
    # -v` look past the definition as the parser does.
    kinds: list[NameKind] = (
        [NameKind.ALIAS]
        if name in session.aliases and aliases_on(session)
        else []
    )
    if name in KEYWORDS:
        kinds.append(NameKind.KEYWORD)
    if has_file is None:
        has_file = program(name, session, registry) is not None
    for consumer in lookup_all(name, session, registry):
        kind = _kind(consumer, name)
        if kind is NameKind.FILE and not has_file:
            continue
        if kind not in kinds:
            kinds.append(kind)
    if NameKind.FILE not in kinds and has_file:
        kinds.append(NameKind.FILE)
    return kinds


def locations(
    name: str,
    session: SessionState,
    registry: MountRegistry,
    all_mode: bool,
    drop: NameKind | None = None,
    has_file: bool | None = None,
) -> list[NameKind]:
    """The kinds to report for one name: hide a layer, then take the top.

    Hiding is a filter over the layer list, never an edit to the
    session, and it runs before the winner is picked. That order is
    what keeps the winner honest: ``type -f`` reports the layer under a
    shadowing function, where filtering afterwards would report nothing
    at all.

    Args:
        name (str): the operand word.
        session (SessionState): shell session (function table).
        registry (MountRegistry): mount registry.
        all_mode (bool): report every layer instead of the winner only.
        drop (NameKind | None): a layer this caller does not resolve.
        has_file (bool | None): whether PATH holds a file for the name,
            as the search answered; None reads Mirage's own programs.
    """
    kinds = classify_all(name, session, registry, has_file)
    if drop is not None:
        kinds = [kind for kind in kinds if kind is not drop]
    return kinds if all_mode else kinds[:1]


def program_file(name: str) -> str:
    """The path of a program's file, where PATH finds it.

    Args:
        name (str): the program name.
    """
    return f"{BIN_PREFIX}/{name}"


def describe(
    name: str,
    kind: NameKind,
    session: SessionState | None = None,
    on_path: OnPath | None = None,
) -> str:
    """Render the verbose line ``command -V`` and ``type`` print.

    A function's line is followed by its body as ``declare -f`` prints it,
    and a file's names where PATH found it, or that the shell remembered
    it there (``hash``).

    Args:
        name (str): the operand word.
        kind (NameKind): the classification.
        session (SessionState | None): shell session, needed to read an
            alias's value and a function's body; every other kind renders
            from the name alone.
        on_path (OnPath | None): what the search found for a file; None
            names Mirage's own program.
    """
    if kind is NameKind.ALIAS and session is not None:
        return f"{name} is aliased to `{session.aliases[name]}'"
    if (
        kind is NameKind.FUNCTION
        and session is not None
        and name in session.functions
    ):
        body = session.functions[name]
        return f"{name} is a function\n" + stored_function_text(
            name,
            body,
            body_alias_values(session, session.function_site(name, body)),
        )
    if kind is NameKind.FILE and on_path is not None and on_path.files:
        if on_path.hashed:
            return f"{name} is hashed ({on_path.files[0]})"
        return f"{name} is {on_path.files[0]}"
    if kind is NameKind.FILE:
        return f"{name} is {program_file(name)}"
    return f"{name} is {DESCRIPTIONS[kind]}"


async def path_files(
    names: Sequence[str],
    session: SessionState,
    registry: MountRegistry,
    dispatch: DispatchFn,
    links: NamespaceReader | None,
    every: bool = False,
    runnable: bool = False,
    path: str | None = None,
    own: bool = True,
) -> dict[str, OnPath]:
    """What bash's command search finds on PATH for each name, as
    ``type``, ``command -v`` and ``which`` report it.

    The shell answers a name it remembered (``hash``) from there, and
    counts the look-up as a hit; a function or builtin of its own never
    reads the table. ``every`` (``type -a``) searches the whole of PATH
    instead, as does a search on another PATH (``command -p``, a
    program's), which has no table of the shell's. Where no file on PATH
    may run, the shell still names the first it found without an
    execute bit, and ``which`` names none.

    Args:
        names (Sequence[str]): the operand words.
        session (SessionState): the session (PATH, cwd, hash table).
        registry (MountRegistry): mount registry.
        dispatch (DispatchFn): op dispatcher.
        links (NamespaceReader | None): the session's links.
        every (bool): each file that may run rather than the first.
        runnable (bool): name only files that may run (``which``).
        path (str | None): the PATH searched when it is not the shell's
            own; None for one unset.
        own (bool): search the shell's own PATH, which reads its hash
            table; False searches ``path``.
    """
    session.sync_hash()
    if own:
        path = visible_env(session).get("PATH")
    stat = stat_by(dispatch)
    answered: dict[str, OnPath] = {}
    for name in names:
        if not name or "/" in name or name in answered:
            continue
        hashed = (
            await remembered(name, session, registry, stat, links)
            if own and not every and searches_path(name, session, registry)
            else None
        )
        if hashed is not None:
            answered[name] = OnPath((hashed.path,), hashed=True)
            continue
        found = await search_path(
            name, session, registry, stat, links, path, every
        )
        answered[name] = OnPath(
            tuple(
                file.path if path else resolve_path(file.path, session.cwd)
                for file in found
                if file.executable or not runnable
            )
        )
    return answered
