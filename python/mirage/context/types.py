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

from collections.abc import Awaitable, Callable
from dataclasses import dataclass

from mirage.io.types import ByteSource, IOResult
from mirage.shell.console import JobConsole
from mirage.shell.types import Redirect
from mirage.types import PathSpec
from mirage.workspace.types import ExecutionNode

# Runs a prepared command under ordered redirects, with a gate for
# each target and the command identity for the single-output fast path.
# The gate is shown the redirect that opens the last target, None when
# no one redirect does.
RedirectResult = tuple["ByteSource | None", "IOResult", "ExecutionNode"]
RedirectRun = Callable[
    ["ByteSource | None", "JobConsole | None", tuple[PathSpec, ...]],
    Awaitable[RedirectResult],
]
RedirectGuard = Callable[
    [tuple[PathSpec, ...], "ByteSource | None", Redirect | None],
    Awaitable[RedirectResult | None],
]
RedirectRunner = Callable[
    [RedirectRun, RedirectGuard | None, str, tuple[str, ...]],
    Awaitable[RedirectResult],
]


@dataclass(slots=True)
class ListingRead:
    """Whether this read may use a listing and whether it did.

    Args:
        direct (bool): ask the service, for what it holds now, past what
            the running command keeps of its earlier answers.
        reused (bool): a listing supplied bytes private to this command.
    """

    direct: bool = False
    reused: bool = False
