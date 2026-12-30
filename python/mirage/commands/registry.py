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

import functools
from collections.abc import Awaitable, Callable, Iterable, Iterator, Sequence
from typing import Protocol, TypeVar, cast, overload

from mirage.commands.spec import CommandSpec
from mirage.commands.spec.builtins import is_builtin_grammar, registered_spec
from mirage.commands.spec.compile import compile_spec
from mirage.commands.spec.constants import OWN_OPTION_LOOP
from mirage.commands.spec.standard import help_page, version_line
from mirage.commands.types import (
    AggregateFn,
    Command,
    CommandFn,
    CommandFnResult,
    Context,
)
from mirage.core.api.base import BackendClient
from mirage.io.stream import yield_bytes
from mirage.io.types import IOResult
from mirage.types import Limit, PathSpec

_Handler = TypeVar("_Handler", bound=Callable[..., Awaitable[CommandFnResult]])
_Handler_co = TypeVar("_Handler_co", covariant=True)


class _RegisteredHandler(CommandFn, Protocol[_Handler_co]):
    """A wrapped handler with one registration for each backend."""

    _registered_commands: list[Command]

    @property
    def __wrapped__(self) -> _Handler_co: ...


def _answer_standard_options(
    name: str, spec: CommandSpec, fn: Callable[..., Awaitable[CommandFnResult]]
) -> tuple[CommandSpec, CommandFn]:
    """Add ``--help`` and ``--version`` to a command, as GNU tools have.

    Either one prints to stdout and exits 0 without running the
    handler. A command that declares its own ``--version``, or a
    program that runs its own option loop (OWN_OPTION_LOOP), answers
    that option itself.

    Args:
        name (str): The command name.
        spec (CommandSpec): The declared grammar.
        fn (Callable[..., Awaitable[CommandFnResult]]): The handler.

    Returns:
        tuple[CommandSpec, CommandFn]: The grammar with both options,
            and the handler that answers them.
    """
    own_version = any(
        "--version" in o.names for o in compile_spec(spec).options
    )
    own_help = is_builtin_grammar(name, spec) and name in OWN_OPTION_LOOP
    help_text = help_page(name, spec)
    version_text = version_line(name)

    @functools.wraps(fn)
    async def wrapper(
        client: BackendClient,
        paths: list[PathSpec],
        texts: list[str],
        ctx: Context,
    ) -> CommandFnResult:
        if not own_help and ctx.flags.get("help") is True:
            return yield_bytes(help_text), IOResult()
        if not own_version and ctx.flags.get("version") is True:
            return yield_bytes(version_text), IOResult()
        return await fn(client, paths, texts, ctx)

    return registered_spec(name, spec), wrapper


def command(
    name: str,
    *,
    vfs: str | list[str] | None,
    spec: CommandSpec,
    filetype: str | None = None,
    aggregate: AggregateFn | None = None,
    write: bool = False,
    limit: Limit | None = None,
) -> Callable[[_Handler], _RegisteredHandler[_Handler]]:
    """Register the decorated handler as a command of one or more VFSes.

    The decorator returns the handler wrapped to answer ``--help`` and
    ``--version``, with one ``Command`` per VFS in its
    ``_registered_commands`` attribute.

    Args:
        name (str): The command name.
        vfs (str | list[str] | None): The VFS name, or several.
        spec (CommandSpec): The command's grammar.
        filetype (str | None): The file extension it handles.
        aggregate (AggregateFn | None): Merges a run split across
            mounts.
        write (bool): Whether it changes files.
        limit (Limit | None): Its output limit.
    """

    def decorator(fn: _Handler) -> _RegisteredHandler[_Handler]:
        full_spec, wrapped = _answer_standard_options(name, spec, fn)
        # functools.wraps shares the wrapped function's attribute list,
        # so copy it: wrapping a builtin must not add to its registrations.
        registrations = list(getattr(wrapped, "_registered_commands", []))
        for vfs_name in vfs if isinstance(vfs, list) else [vfs]:
            registrations.append(
                Command(
                    name=name,
                    spec=full_spec,
                    vfs=vfs_name,
                    filetype=filetype,
                    fn=wrapped,
                    aggregate=aggregate,
                    write=write,
                    limit=limit,
                )
            )
        setattr(wrapped, "_registered_commands", registrations)
        return cast(_RegisteredHandler[_Handler], wrapped)

    return decorator


def registered_commands(
    items: Iterable[Command | CommandFn],
) -> list[Command]:
    """The registrations of *items*, in order.

    Args:
        items (Iterable[Command | CommandFn]): ``Command``
            values and ``@command``-decorated functions.

    Raises:
        TypeError: An item is neither.
    """
    values: list[Command] = []
    for item in items:
        if isinstance(item, Command):
            values.append(item)
            continue
        registrations = getattr(item, "_registered_commands", None)
        if registrations is None or not all(
            isinstance(r, Command) for r in registrations
        ):
            raise TypeError(
                "a command catalog takes Command values "
                "and @command-decorated functions"
            )
        values.extend(registrations)
    return values


class CommandCatalog(Sequence[Command]):
    """A fixed list of commands, looked up by name and file extension.

    Args:
        items (Iterable[Command | CommandFn]): ``Command``
            values and ``@command``-decorated functions; a later one
            wins a lookup.
    """

    __slots__ = ("_items", "_by_key")

    def __init__(self, items: Iterable[Command | CommandFn]) -> None:
        self._items = tuple(registered_commands(items))
        self._by_key = {(c.name, c.filetype): c for c in self._items}

    def __len__(self) -> int:
        return len(self._items)

    @overload
    def __getitem__(self, index: int) -> Command: ...

    @overload
    def __getitem__(self, index: slice) -> Sequence[Command]: ...

    def __getitem__(self, index: int | slice) -> Command | Sequence[Command]:
        return self._items[index]

    def __iter__(self) -> Iterator[Command]:
        return iter(self._items)

    def get(self, name: str, filetype: str | None = None) -> Command | None:
        return self._by_key.get((name, filetype))

    def require(self, name: str, filetype: str | None = None) -> Command:
        found = self.get(name, filetype)
        if found is None:
            raise KeyError(
                f"command {name!r} with filetype {filetype!r} "
                "is not registered"
            )
        return found
