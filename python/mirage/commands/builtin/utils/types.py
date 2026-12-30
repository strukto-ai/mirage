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

from collections.abc import AsyncGenerator, Awaitable, Callable
from dataclasses import dataclass
from datetime import timezone, tzinfo

from mirage.io.types import ByteSource
from mirage.types import LsTimeKind

AsyncReaddirFn = Callable[[str], Awaitable[list[str]]]


@dataclass(frozen=True, slots=True)
class BlockSize:
    """How ``--block-size`` scales the size column.

    Args:
        divisor (int): bytes per printed unit; sizes round up.
        suffix (str): what GNU prints after the count (``K``, ``kB``,
            nothing for a bare number).
        human_base (int | None): 1024 for ``human-readable``, 1000 for
            ``si``, None for a fixed divisor.
    """

    divisor: int = 1
    suffix: str = ""
    human_base: int | None = None


@dataclass(frozen=True, slots=True)
class LsColumns:
    """Which columns an ``ls`` row carries and how its time is spelled.

    Args:
        owner (bool): the owner column; ``-g`` drops it.
        group (bool): the group column; ``-o`` drops it.
        numeric (bool): ``-n``: print the owner and group as ids.
        inode (bool): ``-i``; a VFS has no inode, so the column is ``?``,
            the answer ``stat %i`` already gives.
        blocks (bool): ``-s``: the blocks each entry takes, in the
            ``--block-size`` unit, 1K by default.
        context (bool): ``-Z``; no security context here either, so ``?``
            as GNU prints it on a filesystem without one.
        time_kind (LsTimeKind): which timestamp the time column shows.
        time_style (str): ``locale`` (GNU's default six-month rule),
            ``full-iso``, ``long-iso``, ``iso``, or ``+FORMAT``.
        block_size (BlockSize | None): ``--block-size``, None for bytes.
        zone (tzinfo): the zone the command's ``TZ`` names, which the
            time column reads in; UTC when ``TZ`` is unset.
    """

    owner: bool = True
    group: bool = True
    numeric: bool = False
    author: bool = False
    inode: bool = False
    blocks: bool = False
    context: bool = False
    time_kind: LsTimeKind = LsTimeKind.MTIME
    time_style: str = "locale"
    block_size: BlockSize | None = None
    zone: tzinfo = timezone.utc


@dataclass(frozen=True, slots=True)
class HttpResponse:
    status: int
    reason: str
    # Empty for every redirect hop, which is let go unread; the final
    # hop's arrives as it is read when the request asked for a stream.
    body: ByteSource
    # The URL this hop was asked for and the method the client sent for
    # it: a redirect can move both (a POST becomes a GET on 301, 302 and
    # 303, in httpx as in curl).
    url: str
    # Wire order, names as the server spelled them, repeats kept.
    headers: tuple[tuple[str, str], ...] = ()
    method: str = "GET"
    # The redirect responses followed on the way here, in order; empty
    # when none was followed. curl -i and -v show every hop.
    history: tuple["HttpResponse", ...] = ()

    @property
    def is_error(self) -> bool:
        return self.status >= 400


# A walk that yields what it finds, and for a directory below it the walk
# of that directory.
type Nested[T] = AsyncGenerator[T | Nested[T], None]
