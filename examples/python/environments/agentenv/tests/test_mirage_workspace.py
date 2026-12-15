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

import httpx
import pytest
from clock import GatewayClock
from constants import READ_TTL
from mirage_workspace import MirageWorkspace


class FlakyDaemon:
    """A daemon whose first delete of a workspace is lost on the way back."""

    def __init__(self) -> None:
        self.deleted: list[str] = []
        self.lost: set[str] = {"w1"}
        self.loading = asyncio.Event()
        self.finish = asyncio.Event()

    async def load(self, tar: bytes, override: dict) -> str:
        self.loading.set()
        await self.finish.wait()
        return "w2"

    async def delete(self, workspace_id: str) -> None:
        if workspace_id in self.lost:
            self.lost.discard(workspace_id)
            raise httpx.ReadError("the answer was lost")
        self.deleted.append(workspace_id)


def workspaces(daemon: FlakyDaemon) -> MirageWorkspace:
    return MirageWorkspace(
        "http://gateway:18765/mcp", daemon, GatewayClock(), ()
    )


async def test_service_mounts_use_a_bounded_workspace_cache() -> None:
    clock = GatewayClock()
    try:
        args = ("http://gateway:18765/mcp", FlakyDaemon(), clock)
        user = "pat@example.com"
        mounted = MirageWorkspace(*args, services=("gdrive",))
        config = mounted.config(user, None)
        assert config["cache"] == {"type": "ram"}
        assert config["mounts"]["/gdrive"]["read"] == "bounded"
        assert config["mounts"]["/gdrive"]["ttl"] == READ_TTL
        cli_only = MirageWorkspace(*args, services=("hubspot",))
        assert "cache" not in cli_only.config(user, None)
    finally:
        await clock.http.aclose()


async def test_a_replacement_is_held_before_its_predecessor_goes() -> None:
    daemon = FlakyDaemon()
    daemon.finish.set()
    held = workspaces(daemon)
    held.hold("pat@example.com", "w1", None)

    await held.load("pat@example.com", b"tar")

    assert held.held == {"pat@example.com": "w2"}
    assert held.stale == {"w1"}
    await held.close()
    assert sorted(daemon.deleted) == ["w1", "w2"]


async def test_a_close_keeps_what_it_could_not_delete_and_tries_the_rest() -> (
    None
):
    daemon = FlakyDaemon()
    daemon.lost = {"w2"}
    held = workspaces(daemon)
    held.hold("pat@example.com", "w2", None)
    held.stale = {"w1"}

    with pytest.raises(httpx.ReadError):
        await held.close()

    assert daemon.deleted == ["w1"]
    assert held.stale == {"w2"}
    await held.close()
    assert daemon.deleted == ["w1", "w2"]


async def test_a_reset_waits_for_a_load_under_way() -> None:
    daemon = FlakyDaemon()
    daemon.lost = set()
    held = workspaces(daemon)
    held.hold("pat@example.com", "w1", None)

    loading = asyncio.create_task(held.load("pat@example.com", b"tar"))
    await daemon.loading.wait()
    closing = asyncio.create_task(held.close())
    await asyncio.sleep(0)
    daemon.finish.set()
    await asyncio.gather(loading, closing)

    assert held.held == {}
    assert sorted(daemon.deleted) == ["w1", "w2"]
