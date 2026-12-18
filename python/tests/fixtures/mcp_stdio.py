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
from dataclasses import replace
from pathlib import Path

from mirage.machine.handle import MachineHandle
from mirage.machine.mixin import PipeTransportMixin
from mirage.machine.program import open_program_pipe
from mirage.machine.types import MachinePipe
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
    ``stopped`` counts the ones stopped. With ``stalls``, a stop never
    returns once its command ends, as over an SSH channel whose peer
    never closes it."""

    provider = "local"

    def __init__(self, name: str = "box", stalls: bool = False) -> None:
        super().__init__(name, {"captures": []})
        self.commands: list[str] = []
        self.stopped = 0
        self.connected = False
        self.stalls = stalls

    async def connect(self) -> None:
        self.connected = True

    async def _exec_argv(self, argv, stdin, env, cwd, output, errors):
        return RunResult(exit_code=127)

    async def open_pipe(self, command: str) -> MachinePipe:
        if not self.connected:
            raise ConnectionError(f"{self.name} is not connected")
        self.commands.append(command)
        pipe = await open_program_pipe("/bin/sh", ["-c", command])

        async def stop() -> None:
            await pipe.stop()
            self.stopped += 1
            if self.stalls:
                await asyncio.Event().wait()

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
