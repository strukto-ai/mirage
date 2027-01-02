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

from typing import Any

import pytest
from pydantic import BaseModel, ConfigDict, SecretStr

from mirage import Mount, MountMode, Workspace
from mirage.commands.cli.graphql.build import build_cli
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.spec.types import CommandSpec
from mirage.commands.types import Context
from mirage.core.graphql.spec import build_source
from mirage.io import IOResult
from mirage.policy.constants import ALL_COMMANDS
from mirage.secrets.errors import SecretsError
from mirage.secrets.registry import register_secrets
from mirage.secrets.types import ResolvedSecret
from mirage.server.clone import (
    build_override_mounts,
    clone_workspace_with_override,
    override_system_time,
    override_tools,
)
from mirage.types import Limit
from mirage.utils.clock import ManualClock
from mirage.vfs.gdrive.config import GoogleDriveConfig
from mirage.vfs.gdrive.gdrive import GoogleDriveVFS
from mirage.vfs.ram import RAMVFS
from mirage.vfs.slack import SlackConfig, SlackVFS
from mirage.workspace.snapshot import to_state_dict
from mirage.workspace.snapshot.keys import VFSStateKey


class AccountConfig(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")

    account: str = "default"


async def fetch_account(config: AccountConfig, ref: str) -> ResolvedSecret:
    return ResolvedSecret(fields={"credential": f"{config.account}:{ref}"})


@pytest.mark.asyncio
async def test_a_clone_keeps_the_declared_instances():
    """State carries the env pointers and never the `secrets:` block
    behind them, so a clone that does not carry the declarations
    answers the first read with an unknown source."""
    register_secrets("acct-clone", AccountConfig, fetch_account)
    src = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        secrets={
            "prod": {
                "source": "acct-clone",
                "config": {"account": "a1"},
            }
        },
        env={"TOKEN": {"from": "prod", "ref": "r", "key": "credential"}},
    )
    try:
        clone = await clone_workspace_with_override(src, None)
        try:
            result = await clone.shell('echo "$TOKEN"')
            assert result.exit_code == 0
            assert (await result.stdout_str()) == "a1:r\n"
        finally:
            await clone.close()
    finally:
        await src.close()


@pytest.mark.asyncio
async def test_an_override_replaces_the_declared_instances():
    """A staging clone points at its own accounts; keeping the source
    workspace's would leave it reading production."""
    register_secrets("acct-override", AccountConfig, fetch_account)
    src = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        secrets={
            "prod": {
                "source": "acct-override",
                "config": {"account": "live"},
            }
        },
        env={"TOKEN": {"from": "prod", "ref": "r", "key": "credential"}},
    )
    try:
        clone = await clone_workspace_with_override(
            src,
            {
                "secrets": {
                    "prod": {
                        "source": "acct-override",
                        "config": {"account": "staging"},
                    }
                }
            },
        )
        try:
            result = await clone.shell('echo "$TOKEN"')
            assert (await result.stdout_str()) == "staging:r\n"
        finally:
            await clone.close()
    finally:
        await src.close()


@pytest.mark.asyncio
async def test_an_empty_override_drops_the_declared_instances():
    """An explicit `{}` says "no declarations, use ambient", which a
    truthiness fallback read as "none supplied"."""
    register_secrets("aws-sm", AccountConfig, fetch_account)
    src = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        secrets={
            "aws-sm": {
                "source": "aws-sm",
                "config": {"account": "declared"},
            }
        },
        env={"TOKEN": {"from": "aws-sm", "ref": "r", "key": "credential"}},
    )
    try:
        clone = await clone_workspace_with_override(src, {"secrets": {}})
        try:
            result = await clone.shell('echo "$TOKEN"')
            assert (await result.stdout_str()) == "default:r\n"
        finally:
            await clone.close()
    finally:
        await src.close()


@pytest.mark.asyncio
async def test_an_override_mount_reads_a_pointer():
    """An override mount is built before the clone exists, so its
    credential is fetched against the declarations the clone will run
    with -- unresolved, the pointer reached `SlackConfig` as a
    mapping and construction failed."""
    register_secrets("acct-mount", AccountConfig, fetch_account)
    src = Workspace(
        {
            "/": RAMVFS(),
            "/slack": SlackVFS(config=SlackConfig(token="xoxb-src")),
        },
        mode=MountMode.WRITE,
    )
    try:
        clone = await clone_workspace_with_override(
            src,
            {
                "secrets": {
                    "prod": {
                        "source": "acct-mount",
                        "config": {"account": "live"},
                    }
                },
                "mounts": {
                    "/slack": {
                        "vfs": "slack",
                        "config": {
                            "token": {
                                "from": "prod",
                                "ref": "bot",
                                "key": "credential",
                            }
                        },
                    }
                },
            },
        )
        try:
            mount = clone._registry.mount_for_prefix("/slack")
            token = mount.vfs.config.token
            assert token.get_secret_value() == "live:bot"
        finally:
            await clone.close()
    finally:
        await src.close()


def broken_bootstrap(source: str) -> dict[str, dict]:
    """A declaration the clone cannot build: its own config points at a
    dotenv file that is not there."""
    return {
        "prod": {
            "source": source,
            "config": {
                "account": {
                    "from": "dotenv",
                    "ref": "/no/such/file",
                    "key": "ACCOUNT",
                }
            },
        }
    }


@pytest.mark.asyncio
async def test_a_clone_with_no_override_pointer_builds_no_source():
    """The declarations travel with the clone as declarations, the way
    they did into the source workspace, and are built by the first line
    that fills a managed variable. Building them here would read a
    bootstrap file on behalf of an override that named no pointer."""
    register_secrets("acct-lazy", AccountConfig, fetch_account)
    src = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        secrets=broken_bootstrap("acct-lazy"),
    )
    try:
        clone = await clone_workspace_with_override(src, None)
        try:
            assert set(clone.declared_sources) == {"prod"}
        finally:
            await clone.close()
        # An override that swaps a mount without naming a pointer is
        # the same case.
        clone = await clone_workspace_with_override(
            src, {"mounts": {"/": {"vfs": "ram"}}}
        )
        await clone.close()
    finally:
        await src.close()


@pytest.mark.asyncio
async def test_an_override_pointer_still_builds_the_declared_sources():
    register_secrets("acct-wanted", AccountConfig, fetch_account)
    src = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        secrets=broken_bootstrap("acct-wanted"),
    )
    try:
        with pytest.raises(SecretsError, match="secrets.prod.config.account"):
            await clone_workspace_with_override(
                src,
                {
                    "mounts": {
                        "/slack": {
                            "vfs": "slack",
                            "config": {
                                "token": {
                                    "from": "prod",
                                    "ref": "bot",
                                    "key": "credential",
                                }
                            },
                        }
                    }
                },
            )
    finally:
        await src.close()


@pytest.mark.asyncio
async def test_an_override_mount_with_a_null_write_keeps_the_saved_policy():
    # null means absent, as on every other entry point.
    built = await build_override_mounts(
        {"mounts": {"/r": {"vfs": "ram", "write": None}}}, None
    )
    assert built["/r/"].write is None


def _capped() -> Mount:
    return Mount(
        vfs=RAMVFS(), command_limits={ALL_COMMANDS: Limit(walk_limit=3)}
    )


@pytest.mark.asyncio
async def test_a_clone_keeps_a_mount_limit_unless_the_override_names_one():
    src = Workspace({"/a": _capped(), "/b": _capped()})
    try:
        cloned = await clone_workspace_with_override(
            src,
            {
                "mounts": {
                    "/b": {
                        "vfs": "ram",
                        "command_limits": {ALL_COMMANDS: {"walk_limit": 5}},
                    }
                }
            },
        )
        try:
            assert [cloned.mount(p).vfs.walk_limit for p in ("/a", "/b")] == [
                3,
                5,
            ]
        finally:
            await cloned.close()
    finally:
        await src.close()


@pytest.mark.asyncio
async def test_a_clone_runs_on_the_source_clock():
    vfs = GoogleDriveVFS(GoogleDriveConfig(client_id="c", refresh_token="r"))
    clock = ManualClock()
    src = Workspace({"/g": vfs}, mode=MountMode.WRITE, clock=clock)
    try:
        cloned = await clone_workspace_with_override(src, None)
        try:
            assert cloned.clock is clock
            assert vfs.client.token_manager.clock is clock
        finally:
            await cloned.close()
    finally:
        await src.close()


@pytest.mark.asyncio
async def test_an_override_system_time_starts_the_clone_there():
    src = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        clock=ManualClock(),
        system_time="2026-03-02T09:00:00Z",
    )
    try:
        kept = await clone_workspace_with_override(src, None)
        moved = await clone_workspace_with_override(
            src, {"system_time": "2026-07-01T21:58:17Z"}
        )
        try:
            assert kept.system_time == "2026-03-02T09:00:00Z"
            assert moved.system_time == "2026-07-01T21:58:17Z"
            result = await moved.shell("date -u +%FT%T")
            assert await result.stdout_str() == "2026-07-01T21:58:17\n"
        finally:
            await kept.close()
            await moved.close()
    finally:
        await src.close()


@pytest.mark.parametrize("value", ["yesterday", 1782943097])
def test_an_override_system_time_must_be_an_instant(value):
    with pytest.raises(ValueError):
        override_system_time({"system_time": value})


def test_an_override_without_system_time_keeps_the_recorded_one():
    assert override_system_time(None) is None
    assert override_system_time({"mounts": {}}) is None


class TokenConfig(BaseModel):
    token: SecretStr


async def _say_token(client, paths, texts, ctx: Context):
    return f"{client.config.token.get_secret_value()}\n".encode(), IOResult()


TOKEN_CLI = CLI(
    spec=CommandSpec(name="tok", subcommands=(CommandSpec(name="say"),)),
    handlers={"say": CLIHandler(fn=_say_token)},
    config_model=TokenConfig,
)


@pytest.mark.asyncio
async def test_a_clone_keeps_a_cli_whose_secret_was_redacted():
    src = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    src.register_cli("tok", TOKEN_CLI, config={"token": "sek"})
    try:
        kept = await clone_workspace_with_override(src, None)
        swapped = await clone_workspace_with_override(
            src, {"tools": {"tok": {"config": {"token": "new"}}}}
        )
        try:
            assert (await kept.shell("tok say")).stdout == b"sek\n"
            assert (await swapped.shell("tok say")).stdout == b"new\n"
        finally:
            await kept.close()
            await swapped.close()
    finally:
        await src.close()


@pytest.mark.asyncio
async def test_a_clone_has_the_graphql_operations_its_override_keeps():
    document = "query Version { version } mutation Wipe { wipe }"
    config = {"base_url": "https://example.invalid/graphql"}
    src = Workspace({"/": RAMVFS()}, mode=MountMode.EXEC)
    src.register_cli("api", build_cli(build_source(document)), config=config)
    try:
        narrowed = {**config, "operations": ["version"]}
        kept = await clone_workspace_with_override(src, None)
        fewer = await clone_workspace_with_override(
            src, {"tools": {"api": {"config": narrowed}}}
        )
        try:
            assert b"{version,wipe}" in (await kept.shell("api --help")).stdout
            assert b"{version}" in (await fewer.shell("api --help")).stdout
        finally:
            await kept.close()
            await fewer.close()
    finally:
        await src.close()


@pytest.mark.parametrize(
    "value", [["tok"], {"tok": "new"}, {"tok": {"token": "new"}}]
)
def test_override_tools_require_a_config_or_source(value):
    with pytest.raises(ValueError):
        override_tools({"tools": value})


def test_override_tools_use_source_names_with_or_without_cli_aliases():
    tools = {
        "deepwiki": {
            "source": {"mcp": "https://example.test"},
            "interfaces": {"cli": "wiki"},
        },
        "wiki": {"config": {"account": "other"}},
        "api": {
            "source": {"openapi": "./spec.yaml"},
            "config": {"base_url": "https://example.test"},
        },
    }
    assert override_tools({"tools": tools}) == {
        "deepwiki": {"url": "https://example.test"},
        "wiki": {"account": "other"},
        "api": {"spec": "./spec.yaml", "base_url": "https://example.test"},
    }
    assert override_tools(
        {"tools": {"deepwiki": {"config": {"token": "new"}}}}
    ) == {"deepwiki": {"token": "new"}}


def test_an_override_runs_an_mcp_command_on_its_machine():
    tools = {
        "box": {
            "source": {
                "mcp": {"command": "npx", "args": ["srv"], "cwd": "/srv"}
            },
            "machine": "sandbox",
            "config": {"env": {"TOKEN": "t"}},
        }
    }
    assert override_tools({"tools": tools}) == {
        "box": {
            "command": "npx",
            "args": ["srv"],
            "cwd": "/srv",
            "env": {"TOKEN": "t"},
            "machine": "sandbox",
        }
    }


class LiveRAM(RAMVFS):
    """A RAM VFS that asks to be handed back live."""

    def get_state(self) -> dict[str, Any]:
        return {**super().get_state(), VFSStateKey.NEEDS_OVERRIDE: True}


async def _root_on_live(live: type[RAMVFS]) -> Workspace:
    ws = Workspace({"/a": RAMVFS()}, mode=MountMode.WRITE)
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    return await Workspace.from_state(state, mounts={"/": live()})


class ConfigOnlyRAM(RAMVFS):
    """A live VFS whose state, like S3's, carries no content."""

    def get_state(self) -> dict[str, Any]:
        return {VFSStateKey.TYPE: "ram", VFSStateKey.NEEDS_OVERRIDE: True}

    def load_state(self, state: dict[str, Any]) -> None:
        return None


@pytest.mark.asyncio
@pytest.mark.parametrize("live", [LiveRAM, ConfigOnlyRAM])
async def test_a_clone_shares_a_scratch_root_on_a_live_vfs(live):
    src = await _root_on_live(live)
    try:
        assert (await src.shell("echo hi > /f")).exit_code == 0
        cloned = await clone_workspace_with_override(src, None)
        try:
            assert cloned.mount("/").vfs is src.mount("/").vfs
            assert await (await cloned.shell("cat /f")).stdout_str() == "hi\n"
            assert not cloned.vfs.is_mounted("/tmp/x")
        finally:
            await cloned.close()
    finally:
        await src.close()


@pytest.mark.asyncio
async def test_a_clone_override_for_the_scratch_root_keeps_it_the_root():
    src = Workspace({"/a": RAMVFS()}, mode=MountMode.WRITE)
    try:
        assert (await src.shell("echo hi > /f")).exit_code == 0
        cloned = await clone_workspace_with_override(
            src, {"mounts": {"/": {"vfs": "ram"}}}
        )
        try:
            assert await (await cloned.shell("cat /f")).stdout_str() == "hi\n"
            assert not cloned.vfs.is_mounted("/tmp/x")
        finally:
            await cloned.close()
    finally:
        await src.close()


@pytest.mark.asyncio
async def test_an_override_mount_carries_its_capacity_in_config():
    built = await build_override_mounts(
        {"mounts": {"/d": {"vfs": "ram", "config": {"capacity": "1KB"}}}},
        None,
    )
    vfs = built["/d/"].vfs
    assert isinstance(vfs, RAMVFS)
    assert vfs.usage is not None and vfs.usage.limit == 1024
