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
import os
from pathlib import Path

from mirage.io.types import ByteSource, materialize
from mirage.machine.constants import CGROUP_LINE
from mirage.machine.handle import MachineHandle
from mirage.runtime.types import OutputFn, RunAnswer, RunResult

# The guest built from this checkout; ``cargo build -p mirage-fuse`` makes it.
GUEST_FUSE = os.environ.get(
    "MIRAGE_FUSE_BIN",
    str(Path(__file__).parents[3] / "rust/target/debug/mirage-fuse"),
)


def idle_cgroup(base: Path) -> Path:
    """Make a cgroup folder under ``base`` that reads as an empty, thawed
    group, for a guest on a host with no cgroup filesystem."""
    cgroup = base / "cgroup"
    cgroup.mkdir()
    (cgroup / "cgroup.events").write_text("populated 0\nfrozen 0\n")
    (cgroup / "cgroup.freeze").write_text("0\n")
    return cgroup


class LocalMachine(MachineHandle):
    """A machine whose runs are subprocesses of this host, with ``home``
    as their HOME. Its runs join no cgroup on any host: the guest's groups
    are the folder ``idle_cgroup`` makes, so the probe of the host's own
    (``CGROUP_LINE``) answers that there are none."""

    provider = "localbox"

    def __init__(self, home: str) -> None:
        super().__init__("local")
        self.home = home
        self.execs = 0
        self.lines: list[str] = []
        # A guest crash point the next supervised runs abort at, as a kill
        # would.
        self.fail: str | None = None

    async def connect(self) -> None:
        return None

    async def exec_line(
        self,
        line: str,
        stdin: ByteSource | None,
        env: dict[str, str],
        cwd: str,
        *,
        bounded: bool = False,
    ) -> RunAnswer:
        self.lines.append(line)
        if line == CGROUP_LINE:
            return RunAnswer(exit_code=0)
        return await super().exec_line(line, stdin, env, cwd, bounded=bounded)

    async def _exec_argv(
        self,
        argv: tuple[str, ...],
        stdin: ByteSource | None,
        env: dict[str, str],
        cwd: str,
        output: OutputFn,
        errors: OutputFn,
    ) -> RunResult:
        self.execs += 1
        child = await asyncio.create_subprocess_exec(
            *argv,
            cwd=cwd,
            env={
                "PATH": os.environ.get("PATH", ""),
                "HOME": self.home,
                **(
                    {}
                    if self.fail is None
                    else {"MIRAGE_SYNC_FAIL": self.fail}
                ),
                **env,
            },
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        assert child.stdin and child.stdout and child.stderr

        async def pump(stream: asyncio.StreamReader, sink: OutputFn) -> None:
            while chunk := await stream.read(65536):
                await sink(chunk)

        async def feed(writer: asyncio.StreamWriter) -> None:
            if stdin is not None:
                writer.write(await materialize(stdin))
                await writer.drain()
            writer.close()

        await asyncio.gather(
            feed(child.stdin),
            pump(child.stdout, output),
            pump(child.stderr, errors),
        )
        code = await child.wait()
        return RunResult(exit_code=code if code >= 0 else 128 - code)
