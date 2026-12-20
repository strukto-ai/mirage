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
import copy
import dataclasses
import json

import pytest
from pydantic import BaseModel, Field

from mirage.accessor.base import Accessor, NOOPAccessor
from mirage.commands.cli.builtin.discord import DISCORD
from mirage.commands.cli.builtin.gws import GWS, google_api_accessor
from mirage.commands.cli.builtin.slack import SLACK
from mirage.commands.cli.mcp.types import MCPSource
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.spec.types import CommandSpec
from mirage.core.google.config import GoogleConfig
from mirage.io import IOResult
from mirage.types import MountMode
from mirage.utils.clock import ManualClock
from mirage.vfs.ram import RAMVFS
from mirage.workspace.tools.registry import ToolRegistry
from mirage.workspace.workspace.workspace import Workspace
from tests.fixtures.openapi_server import SPEC, served_openapi


class TokenConfig(BaseModel):
    token: str


async def noop(config, paths, *texts, **flags):
    return None, IOResult()


class ClosingAccessor(Accessor):
    """Records its close, and fails it for the token ``bad``."""

    def __init__(self, config: TokenConfig) -> None:
        self.config = config
        self.closed = False
        self.closes = 0

    async def close(self) -> None:
        self.closed = True
        self.closes += 1
        if self.config.token == "bad":
            raise RuntimeError("logout failed")


def tree(config_model=None, accessor=NOOPAccessor) -> CLI:
    return CLI(
        spec=CommandSpec(name="prog", subcommands=(CommandSpec(name="run"),)),
        handlers={"run": CLIHandler(fn=noop)},
        config_model=config_model,
        accessor=accessor,
    )


def test_install_and_get_and_items():
    reg = ToolRegistry()
    install = reg.install("prog", tree())
    assert install.code_mode is True
    assert install.mcp is False
    assert reg.get("prog") is install
    assert reg.get("other") is None
    assert reg.items() == {"prog": install}


@pytest.mark.asyncio
@pytest.mark.parametrize("with_upload", [False, True])
async def test_openapi_without_cli_distinguishes_null_from_omitted(
    with_upload: bool,
) -> None:
    operations = ["listItems", "createItem"]
    if with_upload:
        operations.append("upload")
    document = copy.deepcopy(SPEC)
    body = document["paths"]["/items"]["post"]["requestBody"]
    schema = body["content"]["application/json"]["schema"]
    schema["properties"]["help"] = {"type": "string", "nullable": True}
    async with served_openapi(document) as api:
        ws = Workspace({"/data": (RAMVFS(), MountMode.WRITE)})
        try:
            await ws.add_tools(
                {
                    "items": {
                        "source": {"openapi": api.spec_url},
                        "config": {
                            "base_url": api.url,
                            "operations": operations,
                        },
                        "interfaces": {"cli": False, "mcp": True},
                    }
                }
            )
            assert "items" not in ws.clis()
            matches = await ws.tools.search("items", mcp=True)
            assert {row["mcp"]: row["readOnlyHint"] for row in matches} == {
                "mcp__items__list_items": True,
                "mcp__items__create_item": False,
                **({"mcp__items__upload": False} if with_upload else {}),
            }
            reader = await ws.session(
                "reader",
                profile={"commands": {"items": {"create-item": "deny"}}},
            )
            assert "mcp__items__list_items" in reader.tools.mcp
            assert "mcp__items__create_item" not in reader.tools.mcp
            create = ws.tools.mcp["mcp__items__create_item"]
            for args in ({"name": "pear"}, {"name": "pear", "help": None}):
                result = await create.execute(args)
                assert not result.is_error, result.text
            assert [json.loads(r["body"]) for r in api.requests] == [
                {"name": "pear"},
                {"name": "pear", "help": None},
            ]
            if with_upload:
                await ws.shell("cat > /data/note.bin", stdin=b"a\x00b\n")
                upload = ws.tools.mcp["mcp__items__upload"]
                result = await upload.execute({"file": "/data/note.bin"})
                assert not result.is_error, result.text
                sent = api.requests[-1]
                assert sent["path"] == "/uploads"
                assert 'filename="note.bin"' in sent["body"]
                assert "\r\n\r\na\x00b\n\r\n--" in sent["body"]
                hidden = await ws.shell("items upload --file /data/note.bin")
                assert hidden.exit_code == 127
                assert len(api.requests) == 3
        finally:
            await ws.close()


def test_invalid_mcp_config_keeps_credentials_out_of_errors() -> None:
    reg = ToolRegistry()
    source = MCPSource("Orders", ())
    with pytest.raises(ValueError, match="MCP server 'orders'"):
        reg.install_source("orders", source, None)
    config = {
        "url": "https://example.com/mcp",
        "auth": {"type": "bearer", "token": "private-value\n"},
    }
    with pytest.raises(ValueError, match="MCP server 'orders': auth") as exc:
        reg.install_source("orders", source, config)
    assert "private-value" not in str(exc.value)
    assert reg.registrations() == {}


def test_registering_a_cli_or_server_needs_a_visible_interface():
    reg = ToolRegistry()
    with pytest.raises(ValueError, match="enable at least one"):
        reg.install("prog", tree(), code_mode=False, shell_enabled=False)
    with pytest.raises(ValueError, match="enable at least one"):
        reg.install_source(
            "orders", MCPSource("Orders", ()), None, code_mode=False, mcp=False
        )
    assert reg.registrations() == {}


def test_visibility_flags_require_booleans_before_install():
    reg = ToolRegistry()
    with pytest.raises(ValueError, match="mcp must be a boolean"):
        reg.install("prog", tree(), mcp="false")
    with pytest.raises(ValueError, match="code_mode must be a boolean"):
        reg.install("prog", tree(), code_mode=1)
    assert reg.items() == {}


def test_two_installs_of_one_spec_hold_their_own_configs():
    reg = ToolRegistry()
    spec = tree(TokenConfig)
    eng = reg.install("prog", spec, {"token": "eng"})
    sup = reg.install("prog-sup", spec, {"token": "sup"})
    assert eng.config is not None and eng.config.token == "eng"
    assert sup.config is not None and sup.config.token == "sup"


def test_name_must_be_a_single_word():
    reg = ToolRegistry()
    with pytest.raises(ValueError, match="single word"):
        reg.install("two words", tree())
    with pytest.raises(ValueError, match="single word"):
        reg.install("", tree())


@pytest.mark.parametrize("key", ["", ".", "..", "a/b", "two words"])
def test_source_key_is_checked_independently_of_the_command(key: str) -> None:
    reg = ToolRegistry()
    with pytest.raises(ValueError, match="invalid tool source name"):
        reg.install("wiki", tree(), source_name=key)
    with pytest.raises(ValueError, match="invalid tool source name"):
        reg.install_source(key, MCPSource("Wiki", ()), None)
    assert reg.registrations() == {}


def test_source_key_can_be_a_shell_builtin_if_the_alias_is_not() -> None:
    reg = ToolRegistry()
    install = reg.install("wiki", tree(), source_name="cd")
    assert reg.by_source("cd") is install


def test_duplicate_name_is_refused():
    reg = ToolRegistry()
    reg.install("prog", tree())
    with pytest.raises(ValueError, match="already installed"):
        reg.install("prog", tree())


def test_shell_builtin_collision_is_refused():
    reg = ToolRegistry()
    with pytest.raises(ValueError, match="shell builtin"):
        reg.install("cd", tree())
    with pytest.raises(ValueError, match="shell builtin"):
        reg.install("kill", tree())


def test_shell_keyword_is_refused():
    # The parser consumes a reserved word, so the install would never be
    # reachable from a line.
    reg = ToolRegistry()
    with pytest.raises(ValueError, match="shell keyword"):
        reg.install("if", tree())
    with pytest.raises(ValueError, match="shell keyword"):
        reg.install("select", tree())


def test_general_command_collision_is_refused():
    reg = ToolRegistry()
    with pytest.raises(ValueError, match="general command"):
        reg.install("grep", tree())
    with pytest.raises(ValueError, match="general command"):
        reg.install("ln", tree())


def test_config_validates_through_the_model_fail_loud():
    reg = ToolRegistry()
    with pytest.raises(ValueError, match="CLI 'prog': token: missing"):
        reg.install("prog", tree(TokenConfig), {})
    with pytest.raises(ValueError, match="unknown config keys: extra"):
        reg.install("prog", tree(TokenConfig), {"token": "x", "extra": 1})


class PortConfig(BaseModel):
    host: str
    port: int


def test_a_refused_config_value_is_not_in_the_error():
    """An account CLI's config is where a fetched credential lands, and
    the create route answers `str(e)` as its 400 detail. Pydantic puts
    the value it refused in `input_value`, so an unparseable secret
    came back to a caller whose only way to name it was a pointer."""
    secret = "sk-live-notanumber"
    reg = ToolRegistry()
    with pytest.raises(ValueError) as caught:
        reg.install("prog", tree(PortConfig), {"host": "h", "port": secret})
    message = str(caught.value)
    assert secret not in message
    assert message == "CLI 'prog': port: int_parsing"
    # The chain would carry the value into any logged traceback.
    assert caught.value.__cause__ is None


def test_an_instance_of_the_model_installs_as_it_is():
    reg = ToolRegistry()
    config = TokenConfig(token="eng")
    assert reg.install("prog", tree(TokenConfig), config).config is config


class ScopedTokenConfig(TokenConfig):
    scope: str = "all"


def test_an_instance_of_a_subclass_is_narrowed_to_the_model():
    reg = ToolRegistry()
    config = ScopedTokenConfig(token="eng")
    stored = reg.install("prog", tree(TokenConfig), config).config
    assert type(stored) is TokenConfig
    assert stored == TokenConfig(token="eng")


class AliasedTokenConfig(BaseModel):
    token: str = Field(alias="api_token")


class ScopedAliasedTokenConfig(AliasedTokenConfig):
    scope: str = "all"


def test_a_subclass_instance_of_an_aliased_model_installs():
    reg = ToolRegistry()
    config = ScopedAliasedTokenConfig(api_token="eng")
    stored = reg.install("prog", tree(AliasedTokenConfig), config).config
    assert type(stored) is AliasedTokenConfig
    assert stored.token == "eng"


@pytest.mark.parametrize(
    "config",
    [
        ScopedTokenConfig(token="eng", scope="read"),
        ScopedTokenConfig(token="eng").model_dump(),
    ],
)
def test_a_subclass_field_the_caller_set_is_refused(config):
    reg = ToolRegistry()
    with pytest.raises(ValueError, match="unknown config keys: scope"):
        reg.install("prog", tree(TokenConfig), config)


@pytest.mark.parametrize(
    "config,message",
    [
        (
            PortConfig(host="h", port=1),
            "CLI 'prog': config must be a mapping or a TokenConfig, got PortConfig",
        ),
        (
            "token",
            "CLI 'prog': config must be a mapping or a TokenConfig, got str",
        ),
        (
            ["token"],
            "CLI 'prog': config must be a mapping or a TokenConfig, got list",
        ),
    ],
)
def test_a_config_that_is_neither_is_refused_by_type(config, message):
    reg = ToolRegistry()
    with pytest.raises(ValueError) as caught:
        reg.install("prog", tree(TokenConfig), config)
    assert str(caught.value) == message


def test_a_model_instance_for_a_spec_without_a_model_is_refused():
    reg = ToolRegistry()
    with pytest.raises(
        ValueError, match="config must be a mapping, got TokenConfig"
    ):
        reg.install("prog", tree(), TokenConfig(token="x"))


def test_config_without_model_is_refused():
    reg = ToolRegistry()
    with pytest.raises(ValueError, match="declares no config_model"):
        reg.install("prog", tree(), {"token": "x"})


def test_no_config_no_model_installs_with_none():
    reg = ToolRegistry()
    assert reg.install("prog", tree()).config is None


@pytest.mark.asyncio
async def test_uninstall_removes_and_unknown_raises():
    reg = ToolRegistry()
    reg.install("prog", tree())
    await reg.uninstall("prog")
    assert reg.get("prog") is None
    with pytest.raises(KeyError, match="not installed"):
        await reg.uninstall("prog")


@pytest.mark.asyncio
async def test_close_closes_every_accessor_past_a_failed_one():
    reg = ToolRegistry()
    spec = tree(TokenConfig, ClosingAccessor)
    failing = reg.install("one", spec, {"token": "bad"})
    other = reg.install("two", spec, {"token": "ok"})
    with pytest.raises(RuntimeError, match="logout failed"):
        await reg.close()
    assert failing.accessor.closed
    assert other.accessor.closed
    assert reg.names() == frozenset()


@pytest.mark.asyncio
async def test_close_lets_a_running_line_finish_before_its_accessor_goes():
    reg = ToolRegistry()
    install = reg.install(
        "prog", tree(TokenConfig, ClosingAccessor), {"token": "ok"}
    )
    release = install.activity.acquire()
    closing = asyncio.create_task(reg.close())
    await asyncio.sleep(0)
    assert not install.accessor.closed
    release()
    await asyncio.wait_for(closing, 1)
    assert install.accessor.closed


@pytest.mark.asyncio
async def test_close_does_not_wait_out_a_line_that_never_ends():
    reg = ToolRegistry()
    install = reg.install(
        "prog", tree(TokenConfig, ClosingAccessor), {"token": "ok"}
    )
    install.activity.acquire()
    await asyncio.wait_for(reg.close(), 5)
    assert install.accessor.closed


@pytest.mark.asyncio
@pytest.mark.parametrize("token", ["ok", "bad"])
async def test_close_gives_a_pending_removal_the_shutdown_grace(token):
    reg = ToolRegistry()
    install = reg.install(
        "prog", tree(TokenConfig, ClosingAccessor), {"token": token}
    )
    release = install.activity.acquire()
    removing = asyncio.create_task(reg.uninstall("prog"))
    await asyncio.sleep(0)
    closing = asyncio.create_task(reg.close())
    try:
        done, _ = await asyncio.wait({closing, removing}, timeout=1)
        assert done == {closing, removing}
        results = await asyncio.gather(
            closing, removing, return_exceptions=True
        )
        if token == "bad":
            assert all(isinstance(result, RuntimeError) for result in results)
        else:
            assert results == [None, None]
        assert install.accessor.closes == 1
    finally:
        release()
        await asyncio.gather(closing, removing, return_exceptions=True)


@pytest.mark.asyncio
async def test_a_cancelled_close_still_closes_and_a_retry_waits_for_it():
    reg = ToolRegistry()
    install = reg.install(
        "prog", tree(TokenConfig, ClosingAccessor), {"token": "ok"}
    )
    release = install.activity.acquire()
    closing = asyncio.create_task(reg.close())
    await asyncio.sleep(0)
    closing.cancel()
    with pytest.raises(asyncio.CancelledError):
        await closing
    assert not install.accessor.closed
    retry = asyncio.create_task(reg.close())
    await asyncio.sleep(0)
    assert not retry.done()
    release()
    await asyncio.wait_for(retry, 1)
    assert install.accessor.closed


@pytest.mark.parametrize("name,spec", [("slack", SLACK), ("discord", DISCORD)])
def test_account_clis_refuse_a_mount_time_scope(name, spec):
    with pytest.raises(
        ValueError, match="unknown config keys: end_time, start_time"
    ):
        ToolRegistry().install(
            name,
            spec,
            {
                "token": "x",
                "start_time": "2026-06-01T00:00:00Z",
                "end_time": "2026-06-02T00:00:00Z",
            },
        )


def test_releasing_clocks_lets_every_install_go():
    registry = ToolRegistry(clock=ManualClock())
    install = registry.install(
        "gws", GWS, {"client_id": "c", "refresh_token": "r"}
    )
    registry.bind_clocks()
    with pytest.raises(ValueError, match="another clock"):
        install.accessor.bind_clock(ManualClock(), "later")
    registry.release_clocks()
    later = ManualClock()
    install.accessor.bind_clock(later, "later")
    assert install.accessor.token_manager.clock is later


@pytest.mark.asyncio
async def test_each_install_holds_its_client_on_its_own():
    shared = google_api_accessor(
        GoogleConfig(client_id="c", refresh_token="r")
    )
    spec = dataclasses.replace(GWS, accessor=lambda _config: shared)
    registry = ToolRegistry(clock=ManualClock())
    registry.install("a", spec, {"client_id": "c", "refresh_token": "r"})
    registry.install("b", spec, {"client_id": "c", "refresh_token": "r"})
    registry.bind_clocks()
    await registry.uninstall("a")
    with pytest.raises(ValueError, match="another clock"):
        shared.bind_clock(ManualClock(), "later")
    await registry.close()
