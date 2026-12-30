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
from mirage_workspace import MirageWorkspace, command_word
from services import (
    AIRTABLE_FILES,
    GATEWAY_KEPT,
    GDRIVE_FILES,
    SLACK_FILES,
    SLACK_UNSERVED,
    SLACK_UPLOADS,
)


@pytest.fixture(autouse=True)
def no_code_mode(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("MIRAGE_QUICKJS_HOME", raising=False)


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
        assert config["mounts"]["/gdrive"]["mode"] == "read"
        cli_only = MirageWorkspace(*args, services=("hubspot",))
        assert "cache" not in cli_only.config(user, None)
    finally:
        await clock.http.aclose()


async def test_a_mounted_service_keeps_only_the_reads_its_mount_lacks() -> (
    None
):
    clock = GatewayClock()
    try:
        args = ("http://gateway:18765/mcp", FlakyDaemon(), clock)
        services = ("linear", "airtable", "hubspot", "gdrive")
        config = MirageWorkspace(*args, services).config("pat@x.com", None)
        commands = config["profiles"]["default"]["commands"]
        # Linear has no mount, so its CLI reads everything.
        assert "/linear" not in config["mounts"]
        assert "linear" not in commands
        assert commands["airtable"]["table"] == {"get": AIRTABLE_FILES}
        assert commands["gws"]["docs"] == {"documents": {"get": GDRIVE_FILES}}
        assert commands["gws"]["gmail"] == "deny"
        # What no CLI or mount does stays at the gateway.
        refused = commands["gateway"]["gdrive-share-file"]
        assert refused["reason"] == "use the gws command"
        linear = {n for n in commands["gateway"] if n.startswith("linear-")}
        assert {
            "linear-list-issues",
            "linear-list-comments",
            "linear-update-issue",
        } < linear
        assert not {"linear-get-issue", "linear-create-comment"} & linear
        kept = {command_word(name) for name in GATEWAY_KEPT}
        assert not kept & set(commands["gateway"])
        # What filters at the service, or no mounted file holds.
        assert not {"record", "comment"} & set(commands["airtable"])
        assert not {"drive", "sheets"} & set(commands["gws"])
    finally:
        await clock.http.aclose()


async def test_messages_are_read_and_written_with_the_clis() -> None:
    clock = GatewayClock()
    try:
        args = ("http://gateway:18765/mcp", FlakyDaemon(), clock)
        services = ("gdrive", "slack", "gmail", "gcal")
        config = MirageWorkspace(*args, services).config("pat@x.com", None)
        for name in ("slack", "gmail"):
            mount = config["mounts"][f"/{name}"]
            assert (mount["vfs"], mount["mode"]) == (name, "read")
        assert "/gcal" not in config["mounts"]
        assert {"slack", "gmail", "gcalendar"} < {
            *config["network"]["allowed_domains"]
        }
        assert config["mounts"]["/tmp"] == {"vfs": "ram", "mode": "write"}
        assert config["mounts"]["/slack"]["command_limits"] == {
            "@all": {"walk_limit": 10_000}
        }
        slack = config["mounts"]["/slack"]["config"]
        assert slack == config["tools"]["slack"]["config"]
        assert slack == {
            "token": "xoxp-pat@x.com",
            "base_url": "http://slack:8090/api",
            "timeout": 120.0,
        }

        commands = config["profiles"]["default"]["commands"]
        methods = commands["slack"]["api"]
        assert methods["conversations.history"] == SLACK_FILES
        assert methods["chat.update"] == SLACK_UNSERVED
        assert methods["files.getUploadURLExternal"] == SLACK_UPLOADS
        # What filters at the service, no mounted file holds, or changes it.
        kept = {
            "search.messages",
            "conversations.list",
            "conversations.open",
            "chat.postMessage",
            "chat.scheduleMessage",
            "reactions.add",
            "reactions.remove",
        }
        assert not kept & set(methods)
        assert commands["gws"] == {
            "docs": {"documents": {"get": GDRIVE_FILES}},
            "people": "deny",
        }
        gateway = commands["gateway"]
        assert gateway["slack-conversations-history"] == SLACK_FILES
        for name, cli in (
            ("slack-send-message", "slack"),
            ("slack-remove-reaction", "slack"),
            ("gmail-send-message", "gws"),
            ("gcal-create-event", "gws"),
        ):
            assert gateway[name] == {
                "decision": "deny",
                "reason": f"use the {cli} command",
            }
        # What no CLI here does.
        assert not {
            "slack-create-conversation",
            "slack-upload-file",
            "gmail-list-users",
            "gcal-respond-to-event",
        } & set(gateway)
        assert "hubspot" not in commands
        bare = MirageWorkspace(*args, ()).config("pat@x.com", None)
        assert set(bare["profiles"]["default"]["commands"]) == {
            "curl",
            "wget",
        }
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


async def test_a_snapshot_is_refused_in_code_mode(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("MIRAGE_QUICKJS_HOME", "/opt/quickjs")
    daemon = FlakyDaemon()
    daemon.finish.set()
    held = workspaces(daemon)
    held.hold("pat@example.com", "w1", None)
    with pytest.raises(ValueError, match="code_execute"):
        await held.load("pat@example.com", b"tar")
    assert held.held == {"pat@example.com": "w1"}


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
