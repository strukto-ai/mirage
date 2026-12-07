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

from collections.abc import AsyncIterable, Awaitable, Callable, Mapping
from dataclasses import dataclass
from typing import Literal, NotRequired, Protocol, TypeAlias, TypedDict

from mirage.types import JsonValue

MountSyncMode: TypeAlias = Literal["lifecycle", "command"]


class MountSyncBlock(TypedDict):
    mode: MountSyncMode
    ignore: NotRequired[list[str] | tuple[str, ...]]
    include: NotRequired[list[str] | tuple[str, ...]]


MountSyncInput: TypeAlias = MountSyncMode | MountSyncBlock


@dataclass(frozen=True, slots=True, kw_only=True)
class ScratchPolicy:
    ignore: tuple[str, ...]
    include: tuple[str, ...]


@dataclass(frozen=True, slots=True, kw_only=True)
class MountSyncConfig(ScratchPolicy):
    mode: MountSyncMode


class DurableSqlDriver(Protocol):
    """Optional barriers that force SQL writes to reach durable storage."""

    @property
    def flush(self) -> Callable[[], Awaitable[None]] | None:
        return None

    @property
    def sync(self) -> Callable[[], Awaitable[None]] | None:
        return None


class SyncScheduler(Protocol):
    """The host timer that schedules a flush before a sandbox pauses."""

    async def schedule_flush_at(self, epoch_ms: int) -> None: ...

    async def cancel_flush(self) -> None: ...


GuestHelperRequest: TypeAlias = Mapping[str, JsonValue]
GuestHelperResponse: TypeAlias = Mapping[str, JsonValue]


@dataclass(frozen=True, slots=True)
class CapturedDelta:
    archive: AsyncIterable[bytes]
    paths: tuple[str, ...]


class GuestSyncTransport(Protocol):
    """The channel for the helper and archives on any machine provider."""

    @property
    def provider_id(self) -> str: ...

    async def exec_helper(
        self, request: GuestHelperRequest
    ) -> GuestHelperResponse: ...

    async def stream_to_guest(
        self, remote_path: str, body: AsyncIterable[bytes]
    ) -> None: ...

    async def stream_from_guest(
        self, remote_path: str
    ) -> AsyncIterable[bytes]: ...

    def supports_pause(self) -> bool: ...

    async def pause_sandbox(self) -> None: ...


class GuestChangeTracker(Protocol):
    """The strategy for loading and tracking guest filesystem changes."""

    @property
    def kind(self) -> Literal["scan", "overlayfs"]: ...

    async def probe(self) -> bool: ...

    async def hydrate(
        self, base_archive: AsyncIterable[bytes], base_rev: int
    ) -> None: ...

    async def apply_host_delta(
        self, delta: AsyncIterable[bytes], new_rev: int
    ) -> None: ...

    async def capture_diff(
        self, since_rev: int, scratch_policy: ScratchPolicy
    ) -> CapturedDelta: ...

    async def ack_published(self, new_rev: int) -> None: ...
