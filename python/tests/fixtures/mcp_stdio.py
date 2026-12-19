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
import sys
from collections.abc import Mapping
from dataclasses import replace
from pathlib import Path

from mirage.machine.constants import pipe_line
from mirage.machine.handle import MachineHandle
from mirage.machine.mixin import PipeTransportMixin
from mirage.machine.program import open_program_pipe
from mirage.machine.types import MachineMemory, MachinePipe
from mirage.runtime.types import RunResult

SERVER = """
from mcp.server.mcpserver import MCPServer

app = MCPServer("local")


@app.tool()
def shout(text: str) -> str:
    \"\"\"Upper-case a text.\"\"\"
    return text.upper()


app.run("stdio")
"""


class LocalMachine(MachineHandle, PipeTransportMixin):
    """A machine whose commands run on this host, each one's stdin and
    stdout held open; ``commands`` keeps what it was asked to run and
    ``stopped`` counts the ones stopped, and ``ended`` is set once one
    is. With ``held``, a stop waits for that event before it ends its
    command, as a provider's stop waits before its final kill; ``env``
    is the machine's own, as a ``machines:`` entry sets it. ``events``
    lists in order the memory a workspace gave it and each pipe it
    opened."""

    provider = "local"

    def __init__(
        self,
        name: str = "box",
        held: asyncio.Event | None = None,
        env: dict[str, str] | None = None,
    ) -> None:
        super().__init__(name, {"captures": [], "env": env or {}})
        self.commands: list[str] = []
        self.stopped = 0
        self.connected = False
        self.held = held
        self.ended = asyncio.Event()
        self.events: list[str] = []

    async def connect(self) -> None:
        self.connected = True

    def bind_memory(self, memory: MachineMemory) -> None:
        super().bind_memory(memory)
        self.events.append("memory")

    async def _exec_argv(self, argv, stdin, env, cwd, output, errors):
        return RunResult(exit_code=127)

    async def open_pipe(
        self,
        command: str,
        env: Mapping[str, str] | None = None,
        cwd: str | None = None,
    ) -> MachinePipe:
        if not self.connected:
            raise ConnectionError(f"{self.name} is not connected")
        self.commands.append(command)
        self.events.append("pipe")
        pipe = await open_program_pipe(
            "/bin/sh", ["-c", pipe_line(command, env, cwd)]
        )

        async def stop() -> None:
            if self.held is not None:
                await self.held.wait()
            await pipe.stop()
            self.stopped += 1
            self.ended.set()

        return replace(pipe, stop=stop)


class PlainMachine(MachineHandle):
    """A machine that cannot hold a command's stdin and stdout open."""

    provider = "plain"

    def __init__(self, name: str = "box") -> None:
        super().__init__(name, {"captures": []})

    async def connect(self) -> None:
        return None

    async def _exec_argv(self, argv, stdin, env, cwd, output, errors):
        return RunResult(exit_code=127)


def stdio_server(directory: Path) -> dict[str, str | list[str]]:
    """The command and args of a one-tool MCP server on stdio.

    Args:
        directory (Path): where its script is written.
    """
    script = directory / "server.py"
    script.write_text(SERVER)
    return {"command": sys.executable, "args": [str(script)]}
