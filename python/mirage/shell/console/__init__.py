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

from typing import TYPE_CHECKING

from mirage.utils.loader import lazy_exports

if TYPE_CHECKING:
    from mirage.shell.console.constants import EXIT_OUTCOME, KILLED_OUTCOME
    from mirage.shell.console.job_console import JobConsole, Outside
    from mirage.shell.console.ram import RAMConsoleStore
    from mirage.shell.console.store import ConsoleStore
    from mirage.shell.console.terminal import (
        Capture,
        Held,
        JobOutput,
        JobSide,
        Tee,
        Terminal,
    )
    from mirage.shell.console.types import (
        Channel,
        ConsoleChunk,
        OwnedStream,
        ReadResult,
        StreamOwner,
    )
    from mirage.shell.console.utils import exit_outcome, killed_outcome

_EXPORTS: dict[str, tuple[str, ...]] = {
    "mirage.shell.console.constants": ("EXIT_OUTCOME", "KILLED_OUTCOME"),
    "mirage.shell.console.job_console": ("JobConsole", "Outside"),
    "mirage.shell.console.ram": ("RAMConsoleStore",),
    "mirage.shell.console.store": ("ConsoleStore",),
    "mirage.shell.console.terminal": (
        "Capture",
        "Held",
        "JobOutput",
        "JobSide",
        "Tee",
        "Terminal",
    ),
    "mirage.shell.console.types": (
        "Channel",
        "ConsoleChunk",
        "OwnedStream",
        "ReadResult",
        "StreamOwner",
    ),
    "mirage.shell.console.utils": ("exit_outcome", "killed_outcome"),
}

__all__ = [
    "EXIT_OUTCOME",
    "KILLED_OUTCOME",
    "Capture",
    "Channel",
    "ConsoleChunk",
    "ConsoleStore",
    "Held",
    "JobConsole",
    "JobOutput",
    "JobSide",
    "Outside",
    "OwnedStream",
    "RAMConsoleStore",
    "ReadResult",
    "StreamOwner",
    "Tee",
    "Terminal",
    "exit_outcome",
    "killed_outcome",
]

__getattr__ = lazy_exports(__name__, _EXPORTS)
