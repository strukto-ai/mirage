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
from contextvars import ContextVar

from mirage.commands.builtin.aggregators import concat_aggregate
from mirage.commands.builtin.generic_bind import generic
from mirage.commands.cli.types import (
    CLI as CLIProgram,
)
from mirage.commands.cli.types import CLIHandler
from mirage.commands.registry import command, registered_commands
from mirage.commands.spec import SPECS
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.commands.types import Command, Context
from mirage.core.api.base import ConfigClient
from mirage.io.types import IOResult, materialize
from mirage.types import FileStat, Limit, PathSpec
from mirage.vfs.ram import RAMVFS

# Set while one of the service's own handlers runs: the reads it makes
# through the dispatcher are its own, which the service answers.
_OWN = ContextVar("command_service_own", default=False)


class Gate:
    started = 0
    active = 0
    peak = 0
    ready: asyncio.Event | None = None


GATE = Gate()


class CommandService(RAMVFS):
    def __init__(self, backend: str) -> None:
        self.metadata_only = backend == "metadata-service"
        super().__init__()
        calls: list[str] = []
        handlers: list[Command] = []
        dropped = {"grep", "rg"} if self.metadata_only else set()
        # The service's own handlers read its store, collecting what they
        # answer while they own it; every other read reaches the refusal
        # below. One with no search of its own lets any read through.
        for name in sorted({"grep", "rg", "rev"} - dropped):
            handlers.extend(self._search(generic(name), calls, backend))
        # Without its own search it has no walk of its own either
        # (``supports``): find and du list through readdir, which refuses
        # what it hides.
        if self.metadata_only:
            handlers.extend(
                generic(name, vfs="ram") for name in ("du", "find")
            )

        @command("calls", vfs="ram", spec=SPECS["cat"])
        async def show_calls(client, paths, texts, ctx):
            body = "".join(line + "\n" for line in calls).encode()
            calls.clear()
            return body, IOResult()

        @command(
            "meter", vfs="ram", spec=SPECS["cat"], aggregate=concat_aggregate
        )
        async def meter(client, paths, texts, ctx):
            return "".join(
                p.raw_path + "\n" for p in paths
            ).encode(), IOResult()

        @command("gate-status", vfs="ram", spec=SPECS["cat"])
        async def gate_status(client, paths, texts, ctx):
            return (
                (
                    f"started={GATE.started} peak={GATE.peak} "
                    f"active={GATE.active}\n"
                ).encode(),
                IOResult(),
            )

        self._commands = handlers + registered_commands(
            [show_calls, meter, gate_status]
        )

    def _search(
        self, original: Command, calls: list[str], backend: str
    ) -> list[Command]:
        is_search = original.name in {"grep", "rg"}
        private = backend == "private-search-service" and is_search
        limit = (
            Limit(walk_limit=1)
            if backend == "limited-search-service" and is_search
            else None
        )
        spec = SPECS[original.name]
        if private:
            spec = CommandSpec(
                name=original.name,
                arguments=(
                    Argument("-i"),
                    Argument("paths", type="path", nargs="*"),
                ),
            )

        @command(original.name, vfs="ram", spec=spec, limit=limit)
        async def search(client, paths, texts, ctx):
            calls.extend(original.name + " " + p.virtual for p in paths)
            if private:
                label = FlagView(ctx.flags, spec=spec).as_str("i", "")
                out = "".join(
                    f"private {label}: {p.raw_path}\n" for p in paths
                )
                return out.encode(), IOResult()
            if original.name == "rev" and paths[0].virtual.endswith(".gated"):
                if GATE.ready is None:
                    GATE.ready = asyncio.Event()
                GATE.started += 1
                GATE.active += 1
                GATE.peak = max(GATE.peak, GATE.active)
                if GATE.started >= 4:
                    GATE.ready.set()
                await GATE.ready.wait()

                async def gated():
                    try:
                        yield (paths[0].raw_path + "\n").encode()
                    finally:
                        GATE.active -= 1

                return gated(), IOResult()
            if original.name == "rev" and paths[0].virtual.endswith(".slow"):

                async def slow():
                    try:
                        yield (paths[0].raw_path + "\n").encode()
                        await asyncio.Event().wait()
                    finally:
                        calls.append("closed " + paths[0].virtual)

                return slow(), IOResult()
            if (
                original.name == "grep"
                and paths
                and paths[0].virtual.endswith(".unterminated")
            ):
                return (
                    paths[0].raw_path + ":unterminated"
                ).encode(), IOResult()
            if original.name == "rev" and paths[0].virtual.endswith(".broken"):

                async def stream():
                    yield b"partial\n"
                    raise PermissionError(
                        13, "Permission denied", paths[0].virtual
                    )

                return stream(), IOResult()
            token = _OWN.set(True)
            try:
                result = await original.fn(client, paths, texts, ctx)
                if result is None:
                    return None
                out, io = result
                return (None if out is None else await materialize(out)), io
            finally:
                _OWN.reset(token)

        return registered_commands([search])

    def commands(self) -> list[Command]:
        return self._commands

    def supports(self, name: str) -> bool:
        if name == "read_tree" and self.metadata_only:
            return False
        return super().supports(name)

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> bytes:
        if _OWN.get() or self.metadata_only:
            return await super().read(path, offset, size)
        raise PermissionError(13, "service exposes search only", path.virtual)

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        if path.virtual.endswith(".deny"):
            raise PermissionError(13, "Permission denied", path.virtual)
        return await super().readdir(path)


async def scope_probe(
    client: ConfigClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
):
    assert ctx.vfs is not None
    size = 0
    for path in paths:
        size += (await ctx.vfs.stat(path)).size or 0
    return (
        str(size) + ":" + ",".join(p.virtual for p in paths) + "\n"
    ).encode(), IOResult()


CLI = CLIProgram(
    spec=CommandSpec(
        name="scope-probe",
        arguments=(Argument("paths", type="path", nargs="*", metavar=""),),
    ),
    handlers={"": CLIHandler(fn=scope_probe)},
)
