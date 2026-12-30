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

from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from typing import Protocol

from mirage.commands.constants import ROOT_CWD
from mirage.commands.spec import CommandSpec
from mirage.commands.spec.types import FlagValue
from mirage.core.api.base import BackendClient
from mirage.execution.process.session import SessionProcesses
from mirage.io.types import ByteSource, CommandOutput
from mirage.rs.find import FindExpr
from mirage.runtime.types import CommandRuntime, ShellFn
from mirage.types import Limit, PathSpec
from mirage.utils.ids import IdSource, SystemIdSource
from mirage.view.types import SessionView
from mirage.workspace.files import Files

WalkCharge = Callable[[PathSpec, int, int, bool], None]
WalkScopeCharge = Callable[[PathSpec, int, int, bool, bool], None]


@dataclass(frozen=True, slots=True)
class Context:
    """Everything a handler gets besides its handle and its operands.

    A command handler is ``fn(client, paths, texts, ctx)`` and a CLI
    leaf too, with the install's client: the same ``ctx``, the facts a
    runtime execution takes too. Files are reached through ``vfs``, the
    session's files, which judge every call at the workspace dispatcher,
    as ``session.vfs`` and a policy's ``ctx.vfs`` do; the session through
    ``session``. A handler reads the fields it needs and ignores the rest;
    the workspace builds one per command or CLI, and ``Mount.run_command``
    adds what only the mount knows (``spec``).

    Args:
        stdin (ByteSource | None): Piped standard input, if any.
        flags (Mapping[str, FlagValue]): The parsed flags. Read them
            through a spec-bound ``FlagView``.
        cwd (PathSpec): The working directory.
        env (dict[str, str] | None): A snapshot of the session
            environment; live access uses ``session``.
        argv (tuple[str, ...]): The words after the head as typed, for a
            diagnostic that quotes one (``cmp: missing operand after
            '-s'``). Empty when a line runs split per operand or per
            mount.
        spec (CommandSpec | None): The resolved grammar; its ``name`` is
            the command's.
        cli_name (str | None): The installed CLI head word for a CLI handler.
        vfs (Files | None): The session's files, run as the line's
            session: reads, writes, links, and where the mounts are.
        session (SessionView | None): The live session, with policy
            applied to writes; ``env`` stays the snapshot.
        processes (SessionProcesses | None): The session's processes.
        shell (ShellFn | None): Run a nested line in the calling
            session, as ``sh -c`` would (awk's pipes and ``system()``).
        ids (IdSource): Where the command draws generated names and
            random values (``mktemp``, ``shuf``): the workspace's
            source, so a seeded workspace replays them.
        runtime (CommandRuntime | None): Where an interpreter command
            runs its code, and what policy lets that code start and load.
        find (FindExpr | None): find's expression, read once by mirage-rs
            for the whole line; ``find`` reads it in place of its words.
        walk_root (str | None): The operand of a cross-mount search
            whose walk this run carries on over one part of its tree: the
            directories from here down to the run's own operand are
            ones that walk came through, so their ignore files govern the
            run, and it looks for parent ignore files up to the root of
            the mount this operand is on. A file other than it is one
            the walk found, not one the line named. None for a run that
            starts its own walk.
        charge_walk_read (WalkCharge | None): Accounts for a delegated
            directory read, with its scope, local limit and reads so far.
    """

    stdin: ByteSource | None = None
    flags: Mapping[str, FlagValue] = field(default_factory=dict)
    cwd: PathSpec = ROOT_CWD
    env: dict[str, str] | None = None
    argv: tuple[str, ...] = ()
    spec: CommandSpec | None = None
    vfs: Files | None = None
    session: SessionView | None = None
    processes: SessionProcesses | None = None
    shell: ShellFn | None = None
    runtime: CommandRuntime | None = None
    ids: IdSource = field(default_factory=SystemIdSource)
    find: FindExpr | None = None
    cli_name: str | None = None
    walk_root: str | None = None
    charge_walk_read: WalkCharge | None = None


CommandFnResult = CommandOutput | None
AggregateFn = Callable[[list[tuple[str, bytes]]], Awaitable[bytes]]


class CommandFn(Protocol):
    """A command handler: ``(client, paths, texts, ctx)``.

    A handler typed for one backend's client is cast to this when it
    is registered.
    """

    def __call__(
        self,
        client: BackendClient,
        paths: list[PathSpec],
        texts: list[str],
        ctx: Context,
    ) -> Awaitable[CommandFnResult]: ...


@dataclass(frozen=True, slots=True)
class Command:
    """One command as a mount registers it.

    Args:
        name (str): The command name.
        spec (CommandSpec): The grammar, with ``--help`` and
            ``--version`` added.
        vfs (str | None): The backend it belongs to.
        filetype (str | None): The file extension it handles, or None
            for every file.
        fn (CommandFn): The handler.
        aggregate (AggregateFn | None): Merges the results of a run
            split across mounts.
        write (bool): Whether it changes files.
        limit (Limit | None): Its output limit.
    """

    name: str
    spec: CommandSpec
    vfs: str | None
    filetype: str | None
    fn: CommandFn
    aggregate: AggregateFn | None = None
    write: bool = False
    limit: Limit | None = None
