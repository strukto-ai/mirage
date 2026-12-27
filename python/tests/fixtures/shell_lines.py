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

from collections.abc import Callable

from mirage.types import MountMode
from mirage.vfs.base import VFS
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from tests.sim.loop import run

Line = tuple[str, str, int]


async def _answers(
    store: Callable[[], VFS], lines: tuple[str, ...]
) -> list[Line]:
    ws = Workspace({"/": store()}, mode=MountMode.WRITE)
    try:
        answers = []
        for line in lines:
            io = await ws.shell(line)
            answers.append(
                (await io.stdout_str(), await io.stderr_str(), io.exit_code)
            )
        return answers
    finally:
        await ws.close()


def shell_lines(*lines: str, store: Callable[[], VFS] = RAMVFS) -> list[Line]:
    """What each line answers, its stdout, stderr and status, run one after
    the other on one session over a RAM mount, in virtual time.

    Args:
        lines (str): the lines.
        store (Callable[[], VFS]): makes the store at ``/``.
    """
    return run(_answers(store, lines))[0]
