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

from collections.abc import AsyncIterator, Awaitable, Callable
from dataclasses import dataclass
from typing import Any, Protocol

from mirage.types import FileStat, PathSpec


class WalkTree(Protocol):
    def __call__(
        self, path: PathSpec, limit: int | None = None
    ) -> Awaitable[AsyncIterator[list[tuple[str, FileStat]]] | None]: ...


@dataclass(frozen=True, slots=True)
class WalkFileCharge:
    """The allowance of one walked file across candidate handlers.

    Args:
        check_owner (Callable): check a configured owner bound without charging.
        charge_handler (Callable): count the file at the admitted handler's bound.
    """

    check_owner: Callable[[int], bool]
    charge_handler: Callable[[int], bool]


ReadTree = Callable[..., Awaitable[dict[str, FileStat] | None]]
WalkCall = Callable[..., Awaitable[Any]]


@dataclass(frozen=True, slots=True)
class FirstRead:
    """What a walk reads first below its one operand, so that it can be
    asked for beside the operand's own stat.

    Args:
        read_tree (ReadTree): what the walk reads with.
        limit (Callable[[PathSpec], int | None]): the entry limit it reads
            the operand under.
        known (Callable[[PathSpec], Awaitable[bool]]): whether the
            operand's stat costs no call; nothing is asked before it then.
        depth (int): how many levels down the walk goes, 1 for a walk that
            gives no number.
    """

    read_tree: ReadTree
    limit: Callable[[PathSpec], int | None]
    known: Callable[[PathSpec], Awaitable[bool]]
    depth: int = 1
