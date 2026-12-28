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
import json
import logging
import os
import re
from collections.abc import AsyncIterator, Callable
from pathlib import Path
from typing import Any

import pytest
import pytest_asyncio
from pydantic import BaseModel, ConfigDict

from mirage import (
    NULL_INDEX,
    VFS,
    BackendClient,
    FileStat,
    IndexCacheStore,
    Mount,
    MountMode,
    PathSpec,
    Workspace,
)
from mirage.cache.file.config import CacheConfig, RedisCacheConfig
from mirage.cache.index import IndexConfig, RedisIndexConfig
from mirage.commands.cli.functions import functions_cli
from mirage.commands.cli.mcp.build import build_cli
from mirage.commands.cli.mcp.types import MCPSource, MCPTool
from mirage.commands.cli.openapi import build_cli as openapi_cli_of
from mirage.commands.cli.specs import (
    register_cli_spec,
    unregister_cli_spec,
)
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.spec.types import CommandSpec
from mirage.core.openapi.spec import build_source
from mirage.errors.types import QuotaExceededError
from mirage.execution.job.handle import JobHandle
from mirage.io import IOResult
from mirage.policy.builtin.output_cap import ALL_COMMANDS
from mirage.secrets import registry
from mirage.secrets.config import SecretRef
from mirage.secrets.registry import register_secrets
from mirage.secrets.types import ResolvedSecret
from mirage.types import (
    ContentType,
    FileType,
    Limit,
    ListingVersion,
    ReadPolicy,
    ReadSpec,
    WritePolicy,
)
from mirage.utils.clock import ManualClock
from mirage.utils.loader import SCRIPT_MODULE_NAME, load_attr
from mirage.utils.ranges import slice_window
from mirage.vfs import registry as vfs_registry
from mirage.vfs.disk import DiskVFS
from mirage.vfs.errors import VFSConfigError
from mirage.vfs.minio import MinIOConfig, MinIOVFS
from mirage.vfs.ram import RAMVFS
from mirage.vfs.registry import build_vfs, register_vfs
from mirage.vfs.s3 import S3VFS, S3Config
from mirage.vfs.secrets import REDACTED_SECRET
from mirage.vfs.slack import SlackConfig, SlackVFS
from mirage.workspace.snapshot.keys import (
    CacheKey,
    JobKey,
    MCPKey,
    MountKey,
    OpenAPIKey,
    StateKey,
    ToolKey,
    VFSStateKey,
)
from mirage.workspace.snapshot.state import (
    apply_state_dict,
    build_mount_args,
    check_saved_entries,
    requires_vfs_override,
    resolve_tool_overrides,
    to_state_dict,
)
from mirage.workspace.store import RAMWorkspaceStateStore
from mirage.workspace.types import ExecutionNode
from mirage.workspace.workspace.types import VFSMount


def _saved_tool(**fields: Any) -> dict[str, Any]:
    return {"name": "x", "spec": "x", "config": None, **fields}


@pytest.mark.parametrize(
    ("prefixes", "tools", "message"),
    [
        (["/a/", "/a"], [], "saves a mount twice: ['/a/']"),
        (["/a/"], [_saved_tool(), _saved_tool()], "saves a tool twice: ['x']"),
        (
            ["/a/"],
            [
                _saved_tool(
                    functions="def x(): ...",
                    script={"source": "", "language": "python"},
                )
            ],
            "snapshot tool 'x' has more than one source: "
            "['functions', 'script']",
        ),
        (["/a/"], [_saved_tool(script="x")], "has a malformed script"),
        (["/a/"], [_saved_tool(mcp=None)], "has a malformed mcp"),
        (["/a/"], [_saved_tool(config=[1])], "has a malformed config"),
    ],
)
def test_entries_no_workspace_saves_are_refused(prefixes, tools, message):
    state = {
        StateKey.MOUNTS: [{MountKey.PREFIX: prefix} for prefix in prefixes],
        StateKey.TOOLS: tools,
        StateKey.SESSIONS: [],
    }
    with pytest.raises(ValueError, match=re.escape(message)):
        check_saved_entries(state)


def test_a_session_saved_twice_is_refused():
    state = {
        StateKey.MOUNTS: [],
        StateKey.TOOLS: [],
        StateKey.SESSIONS: [{"session_id": "s"}, {"session_id": "s"}],
    }
    with pytest.raises(ValueError, match=r"saves a session twice: \['s'\]"):
        check_saved_entries(state)


@pytest.mark.asyncio
async def test_saved_entries_are_checked_before_a_live_workspace_changes():
    ws = Workspace({"/data": (RAMVFS(), MountMode.WRITE)})
    try:
        await ws.shell("echo old > /data/f")
        state = await to_state_dict(ws)
        await ws.shell("echo new > /data/f")
        state[StateKey.MOUNTS] = [*state[StateKey.MOUNTS]] * 2
        with pytest.raises(ValueError, match="saves a mount twice"):
            await apply_state_dict(ws, state)
        assert (await ws.shell("cat /data/f")).stdout == b"new\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("shell", [False, True])
async def test_snapshot_keeps_the_resolved_openapi_output_schema(
    shell: bool,
) -> None:
    schema = {"type": "array", "items": {"$ref": "#/components/schemas/Item"}}
    doc = {
        "openapi": "3.0.3",
        "paths": {
            "/items": {
                "get": {
                    "summary": "List items",
                    "responses": {
                        "200": {"$ref": "#/components/responses/Items"}
                    },
                }
            }
        },
        "components": {
            "responses": {
                "Items": {"content": {"application/json": {"schema": schema}}}
            },
            "schemas": {
                "Item": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "integer", "nullable": True}
                    },
                }
            },
        },
    }
    with Workspace({}) as ws:
        ws.register_cli(
            "catalog",
            openapi_cli_of(build_source(doc)),
            {"spec": "catalog.json", "base_url": "https://example.test"},
            shell=shell,
        )
        state = await to_state_dict(ws)
    with await Workspace._from_state(state) as restored:
        assert ("catalog" in restored.clis()) is shell
        assert (await to_state_dict(restored))[StateKey.TOOLS] == state[
            StateKey.TOOLS
        ]
        session = await restored.session("agent")
        (fn,) = session.tool_functions("code").values()
        assert fn.kind == "openapi" and fn.read_only
        assert fn.output_schema == {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {"id": {"type": ["integer", "null"]}},
            },
        }


@pytest.mark.asyncio
async def test_snapshot_restores_graphql_without_compiling_cli_flags() -> None:
    document = "query Items($help: String) { items(help: $help) { id } }"
    config = {
        "base_url": "https://example.test/graphql",
        "schema_sdl": (
            "type Query { items(help: String): [Item!]! } type Item { id: ID! }"
        ),
        "headers": {"Authorization": "snapshot-secret"},
    }
    with Workspace({}) as ws:
        await ws.add_tools(
            {
                "tracker": {
                    "source": {"graphql": document},
                    "config": config,
                    "interfaces": {
                        "cli": False,
                        "mcp": True,
                        "code_mode": False,
                    },
                }
            }
        )
        state = await to_state_dict(ws)
        assert "snapshot-secret" not in json.dumps(state[StateKey.TOOLS])
        with await ws.copy() as copied:
            assert await copied.tools.list() == await ws.tools.list()
    with await Workspace._from_state(
        state, tools={"tracker": config}
    ) as restored:
        assert not restored.clis()
        assert await restored.tools.search("Items", code_mode=True) == []
        (hit,) = await restored.tools.search("Items")
        assert "cli" not in hit and hit["mcp"] == "mcp__tracker__items"
        assert hit["outputSchema"]["properties"]["items"] == {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {"id": {"type": "string"}},
            },
        }
        assert hit["inputSchema"]["properties"]["help"]["type"] == [
            "string",
            "null",
        ]


@pytest.mark.asyncio
async def test_snapshot_preserves_effective_index_config():
    ws = Workspace(
        {
            "/first": Mount(RAMVFS(), index=IndexConfig(ttl=37)),
            "/default": RAMVFS(),
        },
        index=IndexConfig(ttl=73),
    )
    try:
        restored = await Workspace._from_state(await to_state_dict(ws))
        try:
            for entry in restored.mounts():
                if entry.prefix in ("/first/", "/default/"):
                    ttl = 73 if entry.prefix == "/default/" else 37
                    assert entry.index_config == IndexConfig(ttl=ttl)
                    assert entry.index_store.ttl == ttl
        finally:
            await restored.close()
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "url", ["redis://localhost:6379/2", "redis://user:secret@localhost:6379/2"]
)
async def test_snapshot_preserves_redis_index_with_credential_override(url):
    config = RedisIndexConfig(url=url, key_prefix="test:index:", ttl=91)
    ws = Workspace({"/data": Mount(RAMVFS(), index=config)})
    try:
        state = await to_state_dict(ws)
        saved = next(
            m for m in state[StateKey.MOUNTS] if m[MountKey.PREFIX] == "/data/"
        )
        if "secret" in url:
            assert saved[MountKey.INDEX_CONFIG]["url"] == REDACTED_SECRET
            with pytest.raises(ValueError, match="fresh index credentials"):
                build_mount_args(state)
            args = build_mount_args(
                state, {"/data": Mount(RAMVFS(), index=config)}
            )
        else:
            args = build_mount_args(state)
        assert args.mount_args["/data/"].index == config
        copied = await ws.copy()
        try:
            entry = next(m for m in copied.mounts() if m.prefix == "/data/")
            assert entry.index_config == config
        finally:
            await copied.close()
    finally:
        await ws.close()


# A Redis index that names no prefix keeps none through a snapshot, so the
# restored workspace's keys stay its own.
@pytest.mark.asyncio
async def test_snapshot_keeps_a_redis_index_without_a_prefix_its_own():
    config = RedisIndexConfig(url="redis://localhost:6379/2", ttl=91)
    ws = Workspace({"/data": Mount(RAMVFS(), index=config)})
    try:
        state = await to_state_dict(ws)
        saved = next(
            m for m in state[StateKey.MOUNTS] if m[MountKey.PREFIX] == "/data/"
        )
        assert saved[MountKey.INDEX_CONFIG]["key_prefix"] is None
        assert build_mount_args(state).mount_args["/data/"].index == config
    finally:
        await ws.close()


class FakeConfig(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")


@pytest.fixture(autouse=True)
def fresh_custom(monkeypatch):
    monkeypatch.setattr(registry, "_REGISTERED", {})


@pytest.fixture(autouse=True)
def fresh_mounts(monkeypatch):
    monkeypatch.setattr(vfs_registry, "_CUSTOM", {})


async def _fetch(config: FakeConfig, ref: str) -> ResolvedSecret:
    return ResolvedSecret(fields={"TOKEN": "t0"})


POINTER = {"from": "fake", "ref": "r", "key": "TOKEN"}


class FxConfig(BaseModel):
    token: str
    team: str


async def _echo(config, paths, texts, ctx):
    return None, IOResult()


@pytest.mark.asyncio
async def test_a_cli_s_registered_name_may_hold_a_colon():
    cli = CLI(
        spec=CommandSpec(name="ops:ping"), handlers={"": CLIHandler(fn=_echo)}
    )
    ws = Workspace({"/data": RAMVFS()})
    ws.register_cli("ops", cli)
    state = await to_state_dict(ws)
    await ws.close()
    with pytest.raises(ValueError, match="'ops:ping' is not a CLI's name"):
        await Workspace.from_state(state)
    register_cli_spec(cli)
    try:
        restored = await Workspace.from_state(state)
    finally:
        unregister_cli_spec("ops:ping")
    assert (await restored.shell("type -t ops")).stdout == b"file\n"
    await restored.close()


@pytest.mark.asyncio
async def test_a_cli_override_reads_its_pointer():
    """A restored CLI's override config is read as a config's tools are:
    unread, the pointer met the CLI's config model as a mapping in place
    of the string credential it takes."""
    register_secrets("fake", FakeConfig, _fetch)
    register_cli_spec(
        CLI(
            spec=CommandSpec(name="fx-model"),
            handlers={"": CLIHandler(fn=_echo)},
            config_model=FxConfig,
        )
    )
    state = {StateKey.TOOLS: [{ToolKey.NAME: "fx", ToolKey.SPEC: "fx-model"}]}
    try:
        clis = await resolve_tool_overrides(
            state, {"fx": {"token": POINTER, "team": "ops"}}, None
        )
    finally:
        unregister_cli_spec("fx-model")

    assert clis == {"fx": {"token": "t0", "team": "ops"}}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "kind,key",
    [
        ("mcp", "url"),
        ("openapi", "spec"),
        ("openapi", "base_url"),
        ("openapi", "baseUrl"),
        ("graphql", "base_url"),
        ("graphql", "baseUrl"),
        ("graphql", "schema_sdl"),
        ("graphql", "schemaSdl"),
    ],
)
@pytest.mark.parametrize(
    "pointer", [POINTER, SecretRef.model_validate(POINTER)]
)
async def test_an_override_cannot_save_a_secret_as_a_tool_endpoint(
    kind, key, pointer
):
    entry = {ToolKey.NAME: "api"}
    if kind == "mcp":
        entry[ToolKey.MCP] = {MCPKey.TITLE: "API", MCPKey.TOOLS: []}
        entry[ToolKey.MCP_ONLY] = True
    elif kind == "graphql":
        entry[ToolKey.GRAPHQL] = "query Viewer { viewer { id } }"
    else:
        entry[ToolKey.OPENAPI] = {
            OpenAPIKey.TITLE: "API",
            OpenAPIKey.OPERATIONS: [],
        }
    with pytest.raises(ValueError, match="public"):
        await resolve_tool_overrides(
            {StateKey.TOOLS: [entry]}, {"api": {key: pointer}}, None
        )


@pytest.mark.asyncio
async def test_an_override_reads_only_the_credential_in_http_auth():
    register_secrets("fake", FakeConfig, _fetch)
    entry = {
        ToolKey.NAME: "api",
        ToolKey.GRAPHQL: "query Viewer { viewer { id } }",
    }
    state = {StateKey.TOOLS: [entry]}
    for config in (
        {"auth": {"type": "basic", "username": POINTER, "token": "t"}},
        {"oauth": {"client_id": POINTER, "refresh_token": "t"}},
    ):
        with pytest.raises(ValueError, match="must be public"):
            await resolve_tool_overrides(state, {"api": config}, None)

    auth = {"type": "basic", "username": "user", "token": POINTER}
    tools = await resolve_tool_overrides(state, {"api": {"auth": auth}}, None)
    assert tools == {"api": {"auth": {**auth, "token": "t0"}}}


@pytest.mark.asyncio
async def test_a_modelless_cli_override_refuses_a_pointer():
    """A CLI with no config model has its config written into every
    snapshot as it is, as a script's is, so a pointer read into it would
    land there in plain text."""
    register_secrets("fake", FakeConfig, _fetch)
    plain = CLI(
        spec=CommandSpec(name="plain"), handlers={"": CLIHandler(fn=_echo)}
    )
    state = {StateKey.TOOLS: [{ToolKey.NAME: "plain"}]}

    with pytest.raises(ValueError, match="no model declares is opaque"):
        await resolve_tool_overrides(
            state, {"plain": (plain, {"token": POINTER})}, None
        )


@pytest.mark.asyncio
async def test_a_program_override_requires_code_mode_opt_in():
    plain = CLI(
        spec=CommandSpec(name="reports"), handlers={"": CLIHandler(fn=_echo)}
    )
    program = CLI(spec=plain.spec, program="/opt/reports", machine="sandbox")
    with Workspace({}) as ws:
        ws.register_cli("reports", plain)
        ws.register_cli("shared", plain, mcp=True)
        ws.register_cli("yearly", program, code_mode=True)
        state = await to_state_dict(ws)
    overrides = {"reports": (program, None), "shared": (program, None)}
    with await Workspace._from_state(state, tools=overrides) as restored:
        assert restored.clis()["reports"].cli is program
        session = await restored.session("agent")
        assert set(session.tool_functions("code")) == {"mcp__yearly__yearly"}
        assert set(session.tool_functions("mcp")) == {"mcp__shared__shared"}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "code_mode,mcp,shell",
    [
        (True, False, True),
        (True, True, True),
        (False, False, True),
        (False, True, True),
        (True, False, False),
        (True, True, False),
        (False, True, False),
    ],
)
async def test_a_functions_cli_and_its_visibility_round_trip(
    code_mode, mcp, shell
):
    """A functions install has no name to resolve and no file to read
    again, so its file's text rides in the state and the load rebuilds
    its subcommands from it; the workspace's code mode rides beside."""
    source = (
        "def quote(weight: float) -> float:\n"
        '    """Price a shipment."""\n'
        "    return weight * 5\n"
    )
    ws = Workspace({"/": RAMVFS()}, code_mode="claude_code")
    ws.register_cli(
        "orders",
        functions_cli(source),
        code_mode=code_mode,
        mcp=mcp,
        shell=shell,
    )
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    (saved,) = state[StateKey.TOOLS]
    assert saved[ToolKey.FUNCTIONS] == source
    assert saved.get(ToolKey.CODE_MODE, True) is code_mode
    assert saved.get(ToolKey.MCP_ENABLED, False) is mcp
    assert saved.get(ToolKey.SHELL_ENABLED, True) is shell
    assert ToolKey.MCP not in saved
    assert state[StateKey.CODE_MODE] == "claude_code"
    restored = await Workspace._from_state(state)
    try:
        assert restored.code_mode == "claude_code"
        assert ("orders" in restored.clis()) is shell
        install = restored.registry.tools.registration("orders")
        assert install.code_mode is code_mode
        assert install.mcp is mcp
        cli = install.cli
        assert cli.functions is not None
        assert cli.functions.source == source
        assert [node.name for node in cli.spec.subcommands] == ["quote"]
    finally:
        await restored.close()


FRUIT = MCPSource(
    title="Fruit",
    server="fruit",
    tools=(MCPTool("list_items", "List fruit", {"type": "object"}, {}),),
)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "config,message",
    [
        ({"url": POINTER}, "public"),
        ({"auth": {"type": "header", "name": "Host", "token": "t"}}, "safe"),
    ],
)
async def test_a_replacement_cli_checks_its_http_settings(config, message):
    state = {StateKey.TOOLS: [{ToolKey.NAME: "fruit", ToolKey.SPEC: "git"}]}
    with pytest.raises(ValueError, match=message):
        await resolve_tool_overrides(
            state, {"fruit": (build_cli(FRUIT), config)}, None
        )


@pytest.mark.asyncio
async def test_a_native_mcp_snapshot_never_enables_a_command():
    config = {"url": "https://example.test"}
    with Workspace(
        {}, tools={"fruit": {"spec": FRUIT, "config": config}}
    ) as ws:
        state = await to_state_dict(ws)
    (saved,) = state[StateKey.TOOLS]
    assert saved[ToolKey.MCP_ONLY] is True
    assert ToolKey.SHELL_ENABLED not in saved
    with await Workspace._from_state(state) as restored:
        assert not restored.clis()
        session = await restored.session("agent")
        assert session.tool_functions("mcp")["list_items"].words == (
            "fruit",
            "list_items",
        )


@pytest.mark.asyncio
async def test_v11_hidden_mcp_cli_keeps_its_alias_and_command_policy():
    cli = build_cli(FRUIT)
    ws = Workspace({})
    try:
        ws.register_cli(
            "fx", cli, {"url": "https://example.com"}, shell=False, mcp=True
        )
        await ws.session(
            "restricted", profile={"commands": {"fx": {"list-items": "deny"}}}
        )
        state = await to_state_dict(ws)
        (saved,) = state[StateKey.TOOLS]
        assert saved[ToolKey.SHELL_ENABLED] is False
        assert ToolKey.MCP_ONLY not in saved
        assert "command_tree" not in saved
    finally:
        await ws.close()
    restored = await Workspace._from_state(state)
    try:
        assert not restored.clis()
        (source,) = await restored.tools.list()
        assert source["name"] == "fruit" and source["cli"] is None
        assert "list_items" in restored.tools.mcp
        session = await restored.session("agent")
        assert session.tool_functions("mcp")["list_items"].words == (
            "fx",
            "list-items",
        )
        restricted = await restored.session("restricted")
        assert "list_items" not in restricted.tools.mcp
        await restored.unregister_cli("fx")
        assert await restored.tools.list() == []
    finally:
        await restored.close()


@pytest.mark.asyncio
async def test_a_cli_override_names_a_saved_cli():
    """The restore installs the snapshot's CLIs only, so an override for
    any other name (a typo of one) would be dropped and the saved config
    kept; it is refused instead."""
    state = {StateKey.TOOLS: [{ToolKey.NAME: "tok"}]}

    with pytest.raises(ValueError, match=r"does not hold: \['tko'\]"):
        await resolve_tool_overrides(state, {"tko": {"token": "t"}}, None)


@pytest.mark.asyncio
async def test_a_restore_checks_the_format_before_the_cli_entries():
    """An unsupported snapshot is refused for its format, not for the
    shape of a CLI entry the override was checked against."""
    state = {StateKey.VERSION: -1, StateKey.MOUNTS: [], StateKey.TOOLS: ["x"]}

    with pytest.raises(ValueError, match="snapshot format v-1 not supported"):
        await Workspace._from_state(state, tools={"x": {"token": "t"}})


@pytest.mark.asyncio
async def test_a_script_cli_override_refuses_a_pointer():
    """A script's config is opaque and written into every snapshot as
    it is, so a pointer read into it would land there in plain text."""
    register_secrets("fake", FakeConfig, _fetch)
    script = {"source": "print(1)", "language": "python", "module": "m"}
    state = {
        StateKey.TOOLS: [
            {
                ToolKey.NAME: "pager",
                ToolKey.SPEC: "pager",
                ToolKey.SCRIPT: script,
            }
        ]
    }

    with pytest.raises(ValueError, match="script's config is opaque"):
        await resolve_tool_overrides(
            state, {"pager": {"token": POINTER}}, None
        )


@pytest.mark.asyncio
async def test_state_env_template_holds_the_pointer_never_a_value():
    register_secrets("fake", FakeConfig, _fetch)
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        env={"TOKEN": {"from": "fake", "ref": "r"}, "MODE": "m"},
    )
    try:
        # Fetched into the session, so the template writer has to keep
        # writing the declaration rather than the live var.
        assert (await ws.shell("echo $TOKEN")).exit_code == 0
        state = await to_state_dict(ws)
        env = state[StateKey.ENV]
        assert env["env"] == {"MODE": "m"}
        assert env["managed"]["TOKEN"] == {
            "from": "fake",
            "ref": "r",
            "key": "TOKEN",
        }
    finally:
        await ws.close()


class NotesClient(BackendClient):
    def __init__(self, pages: dict[str, str]) -> None:
        self.pages = pages


class _NotesVFS(VFS):
    """Pages held by its client, read whole."""

    client: NotesClient

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        return [
            FileStat(name=name, size=len(page.encode()), type=FileType.FILE)
            for name, page in sorted(self.client.pages.items())
        ]

    async def read(
        self,
        path: PathSpec,
        index: IndexCacheStore = NULL_INDEX,
        offset: int = 0,
        size: int | None = None,
    ) -> bytes:
        key = path.vfs_path.strip("/")
        if key not in self.client.pages:
            raise FileNotFoundError(path.virtual)
        return slice_window(self.client.pages[key].encode(), offset, size)

    async def stat(
        self, path: PathSpec, index: IndexCacheStore = NULL_INDEX
    ) -> FileStat:
        key = path.vfs_path.strip("/")
        name = path.virtual.rstrip("/").rsplit("/", 1)[-1] or "/"
        if not key:
            return FileStat(name=name, size=None, type=FileType.DIRECTORY)
        if key not in self.client.pages:
            raise FileNotFoundError(path.virtual)
        return FileStat(
            name=name,
            size=len(self.client.pages[key].encode()),
            type=FileType.FILE,
            content=ContentType.TEXT,
        )


class Notes(_NotesVFS):
    """Content the VFS owns rides its state, so a version restores it."""

    def __init__(self, pages: dict[str, str] | None = None) -> None:
        self.notes = NotesClient(dict(pages or {}))
        super().__init__(name="notes", client=self.notes)

    def get_state(self) -> dict:
        return {"type": self.name, "pages": dict(self.notes.pages)}

    def load_state(self, state: dict) -> None:
        self.notes.pages = dict(state.get("pages", {}))


class Bare(_NotesVFS):
    """Keeps the default state, so it has to be handed back live."""

    def __init__(self) -> None:
        super().__init__(name="bare", client=NotesClient({}))


@pytest.mark.asyncio
async def test_registered_content_vfs_rebuilds_without_override():
    register_vfs("notes", Notes)
    ws = Workspace({"/n/": Notes({"a.md": "one\n"})}, mode=MountMode.READ)
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    mount = state[StateKey.MOUNTS][0]
    assert mount[MountKey.VFS_STATE] == {
        "type": "notes",
        "pages": {"a.md": "one\n"},
    }
    # Constructed in code, so no registry reference was stamped: the
    # loader reaches the class through the registered name alone.
    assert mount[MountKey.VFS_REF] is None
    restored = await Workspace.from_state(state)
    try:
        result = await restored.shell("cat /n/a.md")
        assert await result.stdout_str() == "one\n"
        notes = [m for m in restored.mounts() if m.prefix == "/n/"]
        assert isinstance(notes[0].vfs, Notes)
    finally:
        await restored.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("registered", [False, True])
async def test_typescript_kind_locator_restores_without_a_python_class(
    registered,
):
    vfs = build_vfs("ram", {}) if registered else RAMVFS()
    ws = Workspace({"/ram/": vfs}, mode=MountMode.WRITE)
    try:
        await ws.shell("echo portable > /ram/note.txt")
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    for mount in state[StateKey.MOUNTS]:
        mount[MountKey.VFS_CLASS] = mount[MountKey.VFS_STATE][VFSStateKey.TYPE]
    restored = await Workspace.from_state(state)
    try:
        result = await restored.shell("cat /ram/note.txt")
        assert await result.stdout_str() == "portable\n"
    finally:
        await restored.close()


@pytest.mark.asyncio
async def test_unknown_typescript_kind_requests_a_mount_override():
    ws = Workspace({"/ram/": RAMVFS()})
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    mount = state[StateKey.MOUNTS][0]
    mount[MountKey.VFS_CLASS] = "unknown-vfs"
    mount[MountKey.VFS_STATE][VFSStateKey.TYPE] = "unknown-vfs"
    with pytest.raises(ValueError, match="mounts= must include"):
        build_mount_args(state)


@pytest.mark.asyncio
async def test_a_generic_vfs_keeping_the_default_state_needs_an_override():
    ws = Workspace({"/b/": Bare()}, mode=MountMode.READ)
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    assert state[StateKey.MOUNTS][0][MountKey.VFS_STATE] == {
        "type": "bare",
        "needs_override": True,
    }
    # The flag means the same thing in both languages now: hand me back.
    with pytest.raises(ValueError, match="mounts= must include") as exc:
        build_mount_args(state)
    assert "/b/" in str(exc.value)
    args = build_mount_args(state, mounts={"/b/": Bare()})
    assert isinstance(args.mount_args["/b/"].vfs, Bare)


# A config-only state loads into an override of another backend that
# keeps content: the loader finds no files in it and loads none. Mirrors
# the TypeScript test of the same name.
@pytest.mark.asyncio
async def test_a_config_only_state_loads_into_an_override_keeping_content(
    tmp_path,
):
    ws = Workspace({"/b/": Bare()}, mode=MountMode.READ)
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    restored = await Workspace.from_state(
        state, mounts={"/b/": DiskVFS(root=str(tmp_path))}
    )
    try:
        assert (await restored.shell("ls /b/")).exit_code == 0
        assert list(tmp_path.iterdir()) == []
    finally:
        await restored.close()


TAGGED_MODULE = '''
from pydantic import BaseModel

from mirage import NULL_INDEX, BackendClient, VFS, FileStat
from mirage.types import FileType


class AlphaConfig(BaseModel):
    """A decoy: alphabetically first, and not this VFS's config."""
    unrelated: int


class ZetaConfig(BaseModel):
    label: str


class Tagged(VFS):
    CONFIG_CLS = ZetaConfig

    def __init__(self, config: ZetaConfig) -> None:
        self.config = config
        super().__init__(name="tagged", client=BackendClient())

    async def readdir(self, path, index=NULL_INDEX):
        return []

    async def read(self, path, index=NULL_INDEX, offset=0, size=None):
        raise FileNotFoundError(path.virtual)

    async def stat(self, path, index=NULL_INDEX):
        return FileStat(name="/", size=None, type=FileType.DIRECTORY)

    def get_state(self) -> dict:
        return {"type": self.name, "config": {"label": self.config.label}}
'''


@pytest.mark.asyncio
async def test_a_colon_reference_rebuilds_through_the_recorded_ref(
    tmp_path: Path,
):
    module = tmp_path / "tagged_backend.py"
    module.write_text(TAGGED_MODULE)
    ref = f"{module}:Tagged"
    ws = Workspace(
        {
            "/t/": Mount(
                vfs=build_vfs(ref, {"label": "x"}),
                mode=MountMode.READ,
                vfs_ref=ref,
            )
        }
    )
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    mount = state[StateKey.MOUNTS][0]
    # The class ran under the loader's module name, which nothing can
    # import back; the reference the registry built it from is what the
    # loader rebuilds through.
    assert mount[MountKey.VFS_CLASS] == "_mirage_user_backend.Tagged"
    assert mount[MountKey.VFS_REF] == ref
    args = build_mount_args(state)
    rebuilt = args.mount_args["/t/"].vfs
    assert type(rebuilt).__name__ == "Tagged"
    # The config class is the declared CONFIG_CLS, not the first name in
    # the module ending in Config (AlphaConfig would have been picked).
    assert rebuilt.config.label == "x"
    assert args.mount_args["/t/"].vfs_ref == ref


@pytest.mark.asyncio
async def test_a_script_class_with_no_reference_asks_for_an_override(
    tmp_path: Path,
):
    module = tmp_path / "tagged_backend.py"
    module.write_text(TAGGED_MODULE)
    cls = load_attr(f"{module}:Tagged")
    config_cls = load_attr(f"{module}:ZetaConfig")
    # Constructed directly from the loaded class: no registry, no ref.
    ws = Workspace({"/t/": cls(config_cls(label="x"))}, mode=MountMode.READ)
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    assert state[StateKey.MOUNTS][0][MountKey.VFS_REF] is None
    with pytest.raises(ValueError, match="cannot import") as exc:
        build_mount_args(state)
    assert "/t/" in str(exc.value)


class SeededRAM(RAMVFS):
    """Inherits ``name``, so its state reports the builtin's ``ram`` type."""


SEEDED_MODULE = """
from mirage.vfs.ram import RAMVFS


class SeededRAM(RAMVFS):
    pass
"""


@pytest.mark.asyncio
async def test_an_alias_over_a_builtin_rebuilds_through_its_ref_not_its_type():
    register_vfs("seeded", SeededRAM)
    ws = Workspace(
        {
            "/s/": Mount(
                vfs=build_vfs("seeded"), mode=MountMode.WRITE, vfs_ref="seeded"
            )
        }
    )
    try:
        await ws.shell("echo one > /s/a.txt")
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    mount = state[StateKey.MOUNTS][0]
    # The type alone names RAMVFS, which is what the mount used to
    # come back as; the ref is the entry point it was declared through.
    assert mount[MountKey.VFS_STATE]["type"] == "ram"
    assert mount[MountKey.VFS_REF] == "seeded"
    restored = await Workspace.from_state(state)
    try:
        seeded = [m for m in restored.mounts() if m.prefix == "/s/"][0]
        assert type(seeded.vfs) is SeededRAM
        assert seeded.vfs_ref == "seeded"
        result = await restored.shell("cat /s/a.txt")
        assert await result.stdout_str() == "one\n"
    finally:
        await restored.close()


@pytest.mark.asyncio
async def test_a_colon_reference_subclassing_a_builtin_keeps_the_subclass(
    tmp_path: Path,
):
    module = tmp_path / "seeded_backend.py"
    module.write_text(SEEDED_MODULE)
    ref = f"{module}:SeededRAM"
    ws = Workspace(
        {"/s/": Mount(vfs=build_vfs(ref), mode=MountMode.READ, vfs_ref=ref)}
    )
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    assert state[StateKey.MOUNTS][0][MountKey.VFS_STATE]["type"] == "ram"
    loads = tmp_path / "loads"
    module.write_text(
        SEEDED_MODULE
        + f"\nwith open({str(loads)!r}, 'a') as log:\n    log.write('loaded\\n')\n"
    )
    live = RAMVFS()
    placed = build_mount_args(state, mounts={"/s": live})
    assert placed.mount_args["/s/"].vfs is live
    assert not loads.exists()
    rebuilt = build_mount_args(state).mount_args["/s/"].vfs
    assert loads.read_text() == "loaded\n"
    assert type(rebuilt).__name__ == "SeededRAM"
    assert type(rebuilt) is not RAMVFS


@pytest.mark.asyncio
async def test_a_ref_this_process_cannot_resolve_is_not_guessed_from_the_type():
    ws = Workspace({"/s/": RAMVFS()}, mode=MountMode.READ)
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    mount = state[StateKey.MOUNTS][0]
    # Saved by a process that had an alias registered over a class loaded
    # from a script file; this one has neither, and the type would only
    # say RAMVFS.
    mount[MountKey.VFS_REF] = "seeded"
    mount[MountKey.VFS_CLASS] = f"{SCRIPT_MODULE_NAME}.SeededRAM"
    with pytest.raises(ValueError, match="mounts= must include") as exc:
        build_mount_args(state)
    assert "/s/" in str(exc.value)


# A workspace built for the state seats each table as it is read, its cwd
# and variables included, so the session is the one the snapshot recorded
# rather than a fresh one at /.
@pytest.mark.asyncio
async def test_a_built_target_seats_each_table_as_the_session_it_records():
    source = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    try:
        assert (await source.shell("cd /data && TASK=1")).exit_code == 0
        state = await to_state_dict(source)
    finally:
        await source.close()
    target = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.WRITE,
        session_id=state["default_session_id"],
    )
    try:
        await apply_state_dict(target, state, built_for_state=True)
        assert target.get_session(target.default_session_id).cwd == "/data"
    finally:
        await target.close()


# A session the restore has to create runs under the default profile, as
# one created without a profile name does, so a restored session never
# wakes unrestricted.
@pytest.mark.asyncio
async def test_a_session_the_restore_creates_runs_under_the_default_profile():
    source = Workspace({"/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        assert (await source.shell("echo kept > /f.txt")).exit_code == 0
        source.create_session("s2")
        assert (
            await source.shell("export PUBLIC_A=1", session_id="s2")
        ).exit_code == 0
        state = await to_state_dict(source)
    finally:
        await source.close()
    target = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles={"default": {"commands": {"rm": "deny"}}},
    )
    try:
        await apply_state_dict(target, state)
        compiled = target._session_mgr.default_profile
        assert compiled is not None
        restored = target.get_session("s2")
        assert restored.profile == "default"
        assert restored.commands is compiled.policies.commands
        assert restored.scripts is compiled.policies.scripts
        assert (
            target._session_mgr.scripts_of("s2") is compiled.policies.scripts
        )
        assert restored.env.get("PUBLIC_A") == "1"
        refused = await target.shell("rm /f.txt", session_id="s2")
        assert refused.exit_code == 126
        assert refused.stderr == b"rm: Permission denied\n"
        assert (await target.shell("test -e /f.txt")).exit_code == 0
    finally:
        await target.close()


# A checkout landed each table's mount caps over the live session's, so a
# snapshot taken under no profile lifted the target's read-only mount.
# The caps are narrowing: the live ones stay and the table's add to them.
@pytest.mark.asyncio
async def test_a_checkout_keeps_the_live_mount_caps_and_adds_the_tables():
    mounts = {"/a": RAMVFS(), "/b": RAMVFS()}
    source = Workspace(
        mounts,
        mode=MountMode.WRITE,
        session_id="s",
        profiles={"default": {"mounts": {"/b": "read"}}},
    )
    try:
        state = await to_state_dict(source)
    finally:
        await source.close()
    target = Workspace(
        {"/a": RAMVFS(), "/b": RAMVFS()},
        mode=MountMode.WRITE,
        session_id="s",
        profiles={"default": {"mounts": {"/a": "read"}}},
    )
    try:
        await apply_state_dict(target, state)
        assert target.get_session("s").mount_modes == {
            "/a": MountMode.READ,
            "/b": MountMode.READ,
        }
        assert (await target.shell("echo x > /a/f")).exit_code == 1
        assert (await target.shell("echo x > /b/f")).exit_code == 1
    finally:
        await target.close()


# The decisions were written into the snapshot and dropped by the load, so
# a host answering a pending ask by id after a reload found nothing.
@pytest.mark.asyncio
async def test_a_load_keeps_the_ask_decisions_its_tables_recorded():
    source = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles={"default": {"commands": {"rm": "ask"}}},
    )
    try:
        assert (await source.shell("rm /f.txt")).exit_code == 126
        recorded = source.decisions.list()
        state = await to_state_dict(source)
    finally:
        await source.close()
    loaded = await Workspace.from_state(state)
    try:
        assert len(recorded) == 1
        assert loaded.decisions.list() == recorded
    finally:
        await loaded.close()


# A caller's own profile table governs a load as it does a constructor,
# and the restored sessions keep the narrowing it gives them.
@pytest.mark.asyncio
async def test_a_load_takes_the_callers_profiles_and_runtimes():
    source = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.WRITE,
        profiles={"default": {"commands": {"rm": "deny"}}},
    )
    try:
        assert (await source.shell("echo kept > /f.txt")).exit_code == 0
        state = await to_state_dict(source)
    finally:
        await source.close()
    loaded = await Workspace.from_state(
        state,
        profiles={"default": {"commands": {"cat": "deny"}}},
        machines=[],
    )
    try:
        assert [r.name for r in loaded.engines()] == []
        assert (await loaded.shell("cat /f.txt")).exit_code == 126
        assert (await loaded.shell("rm /f.txt")).exit_code == 0
    finally:
        await loaded.close()


class SharedRAM(RAMVFS):
    """Handed back live, and another writer drops a file once captured."""

    def get_state(self) -> dict[str, Any]:
        state = super().get_state()
        self._store.files.pop("/gone.txt")
        return {**state, "needs_override": True}


# A copy shares a mount it cannot rebuild with its origin, and loaded the
# captured bytes back into it: a file another writer dropped after the
# capture came back. Mirrors the TypeScript test of the same name.
@pytest.mark.asyncio
async def test_a_copy_leaves_a_mount_it_shares_as_it_is():
    shared = SharedRAM()
    ws = Workspace({"/r": shared}, mode=MountMode.WRITE)
    try:
        assert (await ws.shell("echo x > /r/gone.txt")).exit_code == 0
        copied = await ws.copy()
        try:
            entry = next(m for m in copied.mounts() if m.prefix == "/r/")
            assert entry.vfs is shared
            assert "/gone.txt" not in shared._store.files
        finally:
            await copied.close()
    finally:
        await ws.close()


# A snapshot prefix the workspace does not mount was skipped in silence
# (#1019); the state is still not restored (never into an ancestor
# mount), but the load now says so.
@pytest.mark.asyncio
async def test_a_snapshot_mount_with_no_matching_prefix_is_reported(caplog):
    source = Workspace({"/a": RAMVFS()}, mode=MountMode.WRITE)
    try:
        state = await to_state_dict(source)
    finally:
        await source.close()
    target = Workspace({"/b": RAMVFS()}, mode=MountMode.WRITE)
    try:
        with caplog.at_level(
            logging.WARNING, logger="mirage.workspace.snapshot.state"
        ):
            await apply_state_dict(target, state)
    finally:
        await target.close()
    messages = [r.getMessage() for r in caplog.records]
    assert any("/a" in m and "not restored" in m for m in messages)
    assert not any("/b" in m for m in messages)


# An alias VFS saves its own config under its own `type` (MinIO reports
# `minio`, as on TypeScript); the redaction check scans every value, so the
# inline credentials still demand an override (#1019).
@pytest.mark.asyncio
async def test_an_alias_saved_with_redacted_creds_requires_an_override():
    minio = MinIOVFS(
        MinIOConfig(
            bucket="b",
            endpoint_url="http://localhost:9000",
            access_key_id="k",
            secret_access_key="s",
        )
    )
    ws = Workspace({"/s3": minio}, mode=MountMode.READ)
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    (mount,) = (
        m
        for m in state[StateKey.MOUNTS]
        if m[MountKey.PREFIX].rstrip("/") == "/s3"
    )
    assert mount[MountKey.VFS_STATE][VFSStateKey.TYPE] == "minio"
    assert requires_vfs_override(mount)
    with pytest.raises(ValueError, match="/s3"):
        build_mount_args(state, None, None)


# The same alias built in code with no inline credentials needs no
# override and comes back as what it was: both the saved class and the
# saved `type` name the alias, whose own entry takes its own config.
@pytest.mark.asyncio
async def test_an_alias_built_in_code_rebuilds_as_itself():
    config = MinIOConfig(bucket="b", endpoint_url="http://localhost:9000")
    ws = Workspace({"/s3": MinIOVFS(config)}, mode=MountMode.READ)
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    (mount,) = (
        m
        for m in state[StateKey.MOUNTS]
        if m[MountKey.PREFIX].rstrip("/") == "/s3"
    )
    assert mount[MountKey.VFS_REF] is None
    assert not requires_vfs_override(mount)
    rebuilt = build_mount_args(state, None, None).mount_args["/s3/"].vfs
    assert isinstance(rebuilt, MinIOVFS)
    assert rebuilt.alias_config == config


# The capture side used to read `cache._entries` unconditionally, which
# only a RAM cache has, so `Workspace.snapshot()` raised AttributeError
# under a Redis cache while the restore side already skipped it.
@pytest.mark.skipif(
    not os.environ.get("REDIS_URL"), reason="REDIS_URL not set"
)
@pytest.mark.asyncio
async def test_to_state_dict_carries_no_entries_for_a_redis_cache():
    ws = Workspace(
        {"/r": RAMVFS()},
        mode=MountMode.WRITE,
        cache=RedisCacheConfig(
            url=os.environ["REDIS_URL"], key_prefix="test-snapshot:"
        ),
    )
    try:
        state = await to_state_dict(ws)
        assert state[StateKey.CACHE][CacheKey.ENTRIES] == []
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_the_read_policy_survives_a_snapshot_round_trip():
    """Restored off the reloaded registry, not off the serialized dict.

    The write side and the read side land independently, so asserting
    that the state dict contains the policy would pass while the loader
    still discarded it. Reloaded without ``mounts=``, so the loader
    reconstructs the saved backend itself -- the one case where the
    saved policy still describes what is being mounted.
    """
    vfs = RAMVFS()
    ws = Workspace(
        {"/d/": vfs},
        mode=MountMode.WRITE,
        read=ReadSpec(policy=ReadPolicy.BOUNDED, ttl=45),
    )
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()

    restored = await Workspace.from_state(state)
    try:
        mount = restored._registry.mount_for_prefix("/d/")
        assert mount.read == ReadSpec(policy=ReadPolicy.BOUNDED, ttl=45)
    finally:
        await restored.close()


@pytest.mark.asyncio
async def test_snapshot_rejects_fresh_on_a_mount_without_caching():
    # A hand-edited snapshot is input like any other: the load entry point runs
    # the same verdict as the constructor, listing arm included.
    ws = Workspace({"/d/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    state[StateKey.MOUNTS][0][MountKey.READ] = ReadPolicy.FRESH.value
    with pytest.raises(ValueError, match="caches reads or listings"):
        await Workspace.from_state(state)


@pytest.mark.asyncio
@pytest.mark.parametrize("version", [3, 4, 8])
async def test_an_older_snapshot_is_refused_with_the_regenerate_message(
    version,
):
    ws = Workspace({"/d/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    state[StateKey.VERSION] = version
    with pytest.raises(ValueError) as exc:
        build_mount_args(state)
    assert f"v{version} not supported" in str(exc.value)
    assert "regenerate" in str(exc.value)


@pytest.mark.asyncio
async def test_an_unversioned_state_dict_is_refused_not_keyerrored():
    """The absent-version hole, newly reachable.

    Every key the loader read used to have a default, so a dict with no
    version was merely odd. v4 makes the read policy required, so an
    unversioned dict would land on a bare KeyError instead of a message
    naming the fix.
    """
    ws = Workspace({"/d/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    del state[StateKey.VERSION]
    with pytest.raises(ValueError) as exc:
        build_mount_args(state)
    assert "unversioned" in str(exc.value)


@pytest.mark.asyncio
@pytest.mark.parametrize("key", [MountKey.READ, MountKey.TTL])
async def test_a_v4_entry_missing_the_read_key_raises_rather_than_defaulting(
    key,
):
    """Required, never `.get(default)`, and named rather than subscripted.

    A dict labelled v4 with the key missing would otherwise install a
    default on a mount that was saved carrying something else -- the
    silent-downgrade failure the whole policy exists to remove. The bare
    subscript said so as `KeyError: 'read'`, which names neither the
    mount nor the fix, where TypeScript's loader named both; a snapshot
    written by a foreign writer is the one that arrives without the key,
    so the two hosts have to refuse it the same way.
    """
    ws = Workspace({"/d/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    del state[StateKey.MOUNTS][0][key]
    with pytest.raises(ValueError) as exc:
        build_mount_args(state)
    assert "/d/" in str(exc.value)
    assert "missing its read policy" in str(exc.value)
    assert "regenerate the snapshot" in str(exc.value)


@pytest.mark.asyncio
@pytest.mark.parametrize("version", [3, 4, 8])
async def test_apply_state_dict_runs_the_version_check_too(version):
    """Both entry points, or the same bytes get two answers.

    ``build_mount_args`` builds a workspace from the state;
    ``apply_state_dict`` restores into one that already exists and is
    what ``version checkout`` and the agent sandbox's hydrate call.
    Checking one entry point only meant a v3 commit was refused through
    ``Workspace.load`` and half-restored through a checkout.
    """
    ws = Workspace({"/d/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    state[StateKey.VERSION] = version

    target = Workspace({}, mode=MountMode.WRITE)
    try:
        with pytest.raises(ValueError) as exc:
            await apply_state_dict(target, state)
        assert f"v{version} not supported" in str(exc.value)
        assert target._registry.try_mount_for_prefix("/d/") is None
    finally:
        await target.close()


@pytest.mark.asyncio
async def test_a_refused_checkout_keeps_the_cache_and_document_bindings():
    state = await _saved_state({"/d/": RAMVFS()})
    state[StateKey.VERSION] = 3
    target = Workspace(
        {"/d": RAMVFS()}, mode=MountMode.WRITE, cache=CacheConfig()
    )
    try:
        await target.cache.set("/d/live", b"x")
        await target.vfs_md("/d/VFS.md")
        with pytest.raises(
            ValueError, match="snapshot format v3 not supported"
        ):
            await apply_state_dict(target, state, replace_cache=True)
        assert await target.cache.get("/d/live") == b"x"
        assert (await target.shell("cat /d/VFS.md")).exit_code == 0
    finally:
        await target.close()


class CountingRAM(RAMVFS):
    """Counts its constructions, so a test sees whether a load built one."""

    builds = 0

    def __init__(self) -> None:
        super().__init__()
        type(self).builds += 1


@pytest.mark.asyncio
async def test_a_newer_format_is_refused_before_any_vfs_is_built(monkeypatch):
    register_vfs("counting", CountingRAM)
    state = await _saved_state(
        {"/c/": Mount(vfs=build_vfs("counting"), vfs_ref="counting")}
    )
    state[StateKey.VERSION] = 999
    monkeypatch.setattr(CountingRAM, "builds", 0)
    with pytest.raises(ValueError, match="snapshot format v999"):
        await Workspace.from_state(state)
    assert CountingRAM.builds == 0


# A state saved while one VFS could sit at two prefixes: the later row names
# the first and both carry the shared files. Each row now loads on its own.
@pytest.mark.asyncio
async def test_a_row_naming_another_as_its_vfs_loads_on_its_own():
    ws = Workspace({"/a": RAMVFS(), "/b": RAMVFS()}, mode=MountMode.WRITE)
    try:
        assert (await ws.shell("echo hi > /a/f")).exit_code == 0
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    rows = {m[MountKey.PREFIX]: m for m in state[StateKey.MOUNTS]}
    rows["/b/"][MountKey.VFS_STATE] = rows["/a/"][MountKey.VFS_STATE]
    rows["/b/"]["same_vfs_as"] = "/a/"
    restored = await Workspace.from_state(state)
    try:
        assert restored.mount("/a").vfs is not restored.mount("/b").vfs
        assert await (await restored.shell("cat /b/f")).stdout_str() == "hi\n"
        assert (await restored.shell("echo x > /a/g")).exit_code == 0
        assert (await restored.shell("cat /b/g")).exit_code == 1
    finally:
        await restored.close()


@pytest.mark.asyncio
async def test_an_overridden_mount_takes_the_default_read_spec():
    """The saved policy belongs to the backend that was saved.

    An override hands back a different instance -- typically a stand-in
    with different capabilities -- so replaying the saved verdict onto
    it can refuse a restore that has nothing wrong with it. A `fresh`
    S3 mount overridden with a RAMVFS is exactly that case.
    """
    minio = MinIOVFS(
        MinIOConfig(
            bucket="b",
            endpoint_url="http://localhost:9000",
            access_key_id="k",
            secret_access_key="s",
        )
    )
    ws = Workspace(
        {"/s3/": minio},
        mode=MountMode.WRITE,
        read=ReadSpec(policy=ReadPolicy.FRESH),
    )
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    assert state[StateKey.MOUNTS][0][MountKey.READ] == ReadPolicy.FRESH.value

    restored = await Workspace.from_state(state, mounts={"/s3/": RAMVFS()})
    try:
        mount = restored._registry.mount_for_prefix("/s3/")
        assert mount.read == ReadSpec()
    finally:
        await restored.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("key", "value", "message"),
    [
        (MountKey.READ, "banana", "fresh, bounded, pinned"),
        (MountKey.TTL, 0, "at least 1 second"),
    ],
)
async def test_a_saved_spec_is_coerced_even_on_an_overridden_mount(
    key, value, message
):
    """The coercion runs before the override resets the spec.

    ``docs/home/yaml.mdx`` states this ("a snapshot naming an unknown
    one is refused whether or not the mount is overridden"), so swapping
    the two statements would break documented behaviour in silence: the
    junk would be discarded along with the spec rather than reported.
    """
    ws = Workspace({"/d/": RAMVFS()}, mode=MountMode.WRITE)
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    state[StateKey.MOUNTS][0][key] = value
    with pytest.raises(ValueError, match=message):
        build_mount_args(state, {"/d/": RAMVFS()})


@pytest.mark.asyncio
async def test_a_restore_into_a_live_workspace_keeps_the_live_read_policy():
    """``apply_state_dict`` restores content, not mount configuration.

    It loads state into mounts that already exist and never re-reads
    their `read`/`ttl`, exactly as it never re-reads `mode`. A
    ``version checkout`` therefore keeps the running workspace's policy.
    Written down here because the saved keys are right there in the
    state dict and the omission otherwise reads as an oversight.
    """
    source = Workspace(
        {"/d/": RAMVFS()},
        mode=MountMode.WRITE,
        read=ReadSpec(policy=ReadPolicy.BOUNDED, ttl=45),
    )
    try:
        state = await to_state_dict(source)
    finally:
        await source.close()
    assert state[StateKey.MOUNTS][0][MountKey.TTL] == 45

    target = Workspace(
        {"/d/": RAMVFS()},
        mode=MountMode.WRITE,
        read=ReadSpec(policy=ReadPolicy.BOUNDED, ttl=90),
    )
    try:
        await apply_state_dict(target, state)
        assert target._registry.mount_for_prefix("/d/").read.ttl == 90
    finally:
        await target.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["copy", "load"])
@pytest.mark.parametrize(
    "folder_versions, listing_version",
    [(True, ListingVersion.FOLDER), (False, ListingVersion.NONE)],
)
async def test_a_rebuilt_disk_mount_keeps_its_folder_versions(
    tmp_path, route, folder_versions, listing_version
):
    root = tmp_path / "root"
    root.mkdir()
    ws = Workspace({"/d": DiskVFS(str(root), folder_versions=folder_versions)})
    try:
        if route == "copy":
            rebuilt = await ws.copy()
        else:
            snap = tmp_path / "ws.tar"
            await ws.snapshot(snap)
            rebuilt = await Workspace.load(snap)
        try:
            vfs = rebuilt.mount("/d").vfs
            assert vfs.folder_versions is folder_versions
            assert vfs.listing_version is listing_version
            assert Path(vfs.root) != root
        finally:
            await rebuilt.close()
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["copy", "load"])
@pytest.mark.parametrize("kind", ["ram", "disk"])
@pytest.mark.parametrize("limit", [2, -1])
@pytest.mark.parametrize("scope", ["workspace", "mount"])
async def test_a_rebuilt_local_mount_keeps_its_walk_limit(
    tmp_path, route, kind, limit, scope
):
    root = tmp_path / "root"
    root.mkdir()
    vfs = RAMVFS() if kind == "ram" else DiskVFS(str(root))
    table = {ALL_COMMANDS: Limit(walk_limit=limit)}
    ws = (
        Workspace({"/d": vfs}, command_limits=table)
        if scope == "workspace"
        else Workspace({"/d": Mount(vfs=vfs, command_limits=table)})
    )
    try:
        if route == "copy":
            rebuilt = await ws.copy()
        else:
            snap = tmp_path / "ws.tar"
            await ws.snapshot(snap)
            rebuilt = await Workspace.load(snap)
        try:
            assert rebuilt.mount("/d").vfs.walk_limit == limit
        finally:
            await rebuilt.close()
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["copy", "load"])
@pytest.mark.parametrize("max_memory", [1 << 20, None])
async def test_a_rebuilt_workspace_keeps_its_max_memory(
    tmp_path, route, max_memory
):
    ws = Workspace({"/d": RAMVFS()}, max_memory=max_memory)
    try:
        if route == "copy":
            rebuilt = await ws.copy()
        else:
            snap = tmp_path / "ws.tar"
            await ws.snapshot(snap)
            rebuilt = await Workspace.load(snap)
        try:
            memory = rebuilt.registry.memory
            assert (None if memory is None else memory.limit) == max_memory
        finally:
            await rebuilt.close()
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["copy", "load"])
@pytest.mark.parametrize(
    "network", [False, {"allowed_domains": ["10.0.0.0/8"]}]
)
async def test_a_rebuilt_workspace_keeps_its_network(tmp_path, route, network):
    ws = Workspace({"/d": RAMVFS()}, network=network)
    try:
        if route == "copy":
            rebuilt = await ws.copy()
        else:
            snap = tmp_path / "ws.tar"
            await ws.snapshot(snap)
            rebuilt = await Workspace.load(snap)
        try:
            assert rebuilt.network == network
            assert rebuilt.registry.network is not None
        finally:
            await rebuilt.close()
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("named", [None, {}])
async def test_an_override_naming_no_limits_keeps_the_saved_ones(named):
    saved = {"cat": Limit(max_bytes=2)}
    ws = Workspace({"/d": Mount(vfs=RAMVFS(), command_limits=saved)})
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    override = (
        Mount(vfs=RAMVFS())
        if named is None
        else Mount(vfs=RAMVFS(), command_limits=named)
    )
    restored = await Workspace.from_state(state, mounts={"/d/": override})
    try:
        assert restored.mount("/d").command_limits["cat"].max_bytes == 2
    finally:
        await restored.close()


class RootOnlyDisk(DiskVFS):
    def __init__(self, root: str) -> None:
        super().__init__(root)


class OffOnlyDisk(DiskVFS):
    def __init__(self, root: str) -> None:
        super().__init__(root, folder_versions=False)


class DefaultOffDisk(DiskVFS):
    def __init__(self, root: str, folder_versions: bool = False) -> None:
        super().__init__(root, folder_versions=folder_versions)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "cls, kwargs, expected",
    [
        (RootOnlyDisk, {}, ListingVersion.FOLDER),
        (OffOnlyDisk, {}, ListingVersion.NONE),
        (DefaultOffDisk, {"folder_versions": True}, ListingVersion.FOLDER),
    ],
)
async def test_a_registered_disk_subclass_rebuilds_with_its_own_knob(
    tmp_path, cls, kwargs, expected
):
    register_vfs(cls.__name__.lower(), cls)
    mount = Mount(
        vfs=build_vfs(cls.__name__.lower(), {"root": str(tmp_path), **kwargs}),
        mode=MountMode.WRITE,
        vfs_ref=cls.__name__.lower(),
    )
    ws = Workspace({"/d": mount})
    try:
        rebuilt = await ws.copy()
        try:
            vfs = rebuilt.mount("/d").vfs
            assert type(vfs) is cls
            assert vfs.listing_version is expected
        finally:
            await rebuilt.close()
    finally:
        await ws.close()


def _disk_state(state: dict) -> dict:
    return next(
        m[MountKey.VFS_STATE]
        for m in state[StateKey.MOUNTS]
        if m[MountKey.PREFIX] == "/d/"
    )


@pytest.mark.asyncio
async def test_a_saved_disk_mount_without_the_knob_rebuilds_versioned(
    tmp_path,
):
    ws = Workspace({"/d": DiskVFS(str(tmp_path), folder_versions=False)})
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    del _disk_state(state)[VFSStateKey.CONFIG]["folder_versions"]
    rebuilt = await Workspace.from_state(state)
    try:
        assert rebuilt.mount("/d").vfs.listing_version is ListingVersion.FOLDER
    finally:
        await rebuilt.close()


@pytest.mark.asyncio
async def test_a_saved_non_boolean_knob_is_refused(tmp_path):
    ws = Workspace({"/d": DiskVFS(str(tmp_path))})
    try:
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    _disk_state(state)[VFSStateKey.CONFIG]["folder_versions"] = "false"
    with pytest.raises(VFSConfigError, match="must be a boolean"):
        await Workspace.from_state(state)


class NotesRAM(RAMVFS):
    name = "notes"

    def commands(self):
        return []


@pytest.mark.asyncio
async def test_a_disk_state_loads_into_ram_without_following_a_link(tmp_path):
    # A disk state names each file by host path and the load reads it
    # later: a link put in its place since must not carry a host file
    # in, the refusal lands before any mount loads, a RAM mount under
    # its own name still takes the files, and a mount keeping no content
    # of its own reads none of them.
    captured = tmp_path / "captured"
    captured.write_bytes(b"mine")
    config = MinIOConfig(
        bucket="b",
        endpoint_url="http://localhost:9000",
        access_key_id="k",
        secret_access_key="s",
    )
    ws = Workspace(
        {"/a": RAMVFS(), "/d": NotesRAM(), "/s": MinIOVFS(config)},
        mode=MountMode.WRITE,
    )
    try:
        state = await to_state_dict(ws)
        for m in state[StateKey.MOUNTS]:
            file = {"/d/": captured, "/s/": tmp_path / "gone"}.get(
                m[MountKey.PREFIX]
            )
            if file is not None:
                m[MountKey.VFS_STATE] = {
                    "type": "disk",
                    "files": {"sub/f": file},
                }
        await apply_state_dict(ws, state)
        assert await ws.vfs.read("/d/sub/f") == b"mine"
        await ws.vfs.write("/a/kept", b"live")
        (tmp_path / "secret").write_bytes(b"host")
        captured.unlink()
        captured.symlink_to(tmp_path / "secret")
        with pytest.raises(OSError):
            await apply_state_dict(ws, state)
        assert await ws.vfs.read("/a/kept") == b"live"
        assert await ws.vfs.read("/d/sub/f") == b"mine"
    finally:
        await ws.close()


def _s3_conditional() -> Mount:
    return Mount(
        S3VFS(S3Config(bucket="b")),
        mode=MountMode.WRITE,
        write=WritePolicy.CONDITIONAL,
    )


@pytest_asyncio.fixture
async def track() -> AsyncIterator[Callable[[Workspace], Workspace]]:
    built: list[Workspace] = []

    def keep(ws: Workspace) -> Workspace:
        built.append(ws)
        return ws

    yield keep
    for ws in reversed(built):
        await ws.close()


async def _saved_state(mounts: dict[str, VFSMount]) -> dict[str, Any]:
    ws = Workspace(mounts, mode=MountMode.WRITE, cache=CacheConfig())
    try:
        return await to_state_dict(ws)
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["state", "copy"])
async def test_the_write_policies_survive_each_entry_point(track, route):
    # Two mounts with two values and a workspace default for later mounts.
    ws = track(
        Workspace(
            {
                "/s3/": S3VFS(S3Config(bucket="b")),
                "/d/": Mount(
                    RAMVFS(), mode=MountMode.WRITE, write="unconditional"
                ),
            },
            mode=MountMode.WRITE,
            write="conditional",
            cache=CacheConfig(),
        )
    )
    if route == "copy":
        back = track(await ws.copy())
    else:
        state = await to_state_dict(ws)
        back = track(
            await Workspace.from_state(
                state, mounts={"/s3/": S3VFS(S3Config(bucket="b"))}
            )
        )
    assert back.mount("/s3/").write is WritePolicy.CONDITIONAL
    assert back.mount("/d/").write is WritePolicy.UNCONDITIONAL
    added = back.add_mount(
        "/more", S3VFS(S3Config(bucket="b")), MountMode.WRITE
    )
    assert added.write is WritePolicy.CONDITIONAL


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "override, message",
    [
        (RAMVFS, "ram does not"),
        (
            lambda: Mount(
                S3VFS(S3Config(bucket="b")),
                mode=MountMode.WRITE,
                write="unconditional",
            ),
            "saved write: conditional",
        ),
    ],
    ids=["cannot-honour", "names-another"],
)
async def test_a_load_override_keeps_the_saved_write_policy(override, message):
    # Unlike read, the saved write policy is kept: an override is refused.
    state = await _saved_state({"/s3/": _s3_conditional()})
    with pytest.raises(ValueError, match=message):
        await Workspace.from_state(state, mounts={"/s3/": override()})


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "level, value, message",
    [
        ("mount", None, "missing its write policy"),
        ("mount", 1, "unknown write policy '1'"),
        ("mount", [], "unknown write policy"),
        ("mount", "conditional", "ram does not"),
        ("workspace", None, "missing its workspace write policy"),
        ("workspace", 1, "unknown write policy '1'"),
        ("workspace", ["unconditional"], "unknown write policy"),
    ],
)
async def test_a_saved_write_policy_is_judged_at_load(level, value, message):
    # A value no writer of ours would emit is refused, never cast.
    state = await _saved_state({"/d/": RAMVFS()})
    holder = state[StateKey.MOUNTS][0] if level == "mount" else state
    key = MountKey.WRITE if level == "mount" else StateKey.WRITE
    if value is None:
        del holder[key]
    else:
        holder[key] = value
    with pytest.raises(ValueError, match=message):
        await Workspace.from_state(state)


@pytest.mark.asyncio
async def test_a_version_kept_without_bytes_is_not_snapshotted(track):
    # It has no bytes to restore; captured, it would come back an empty file.
    ws = track(
        Workspace({"/d": RAMVFS()}, mode=MountMode.WRITE, cache=CacheConfig())
    )
    await ws._cache.set("/d/a", b"bytes", fingerprint="v1")
    await ws._cache.keep_fingerprints({"/d/b": "v2"})
    state = await to_state_dict(ws)
    keys = [e["key"] for e in state[StateKey.CACHE][CacheKey.ENTRIES]]
    assert keys == ["/d/a"]


@pytest.mark.asyncio
async def test_restored_cache_entry_ages_on_the_injected_clock(track):
    src = track(
        Workspace(
            {"/": RAMVFS()},
            mode=MountMode.WRITE,
            clock=ManualClock(start=1000.0),
            cache=CacheConfig(),
        )
    )
    await src._cache.set("/c.txt", b"cached", ttl=10)
    state = await to_state_dict(src)
    clock = ManualClock(start=1000.0)
    restored = track(await Workspace.from_state(state, clock=clock))
    assert await restored._cache.exists("/c.txt") is True
    clock.advance(9)
    assert await restored._cache.exists("/c.txt") is True
    clock.advance(1)
    assert await restored._cache.exists("/c.txt") is False


@pytest.mark.asyncio
async def test_copy_keeps_the_workspace_clock(track):
    clock = ManualClock(start=1000.0)
    ws = track(
        Workspace(
            {"/": RAMVFS()},
            mode=MountMode.WRITE,
            clock=clock,
            cache=CacheConfig(),
        )
    )
    copied = track(await ws.copy())
    await copied._cache.set("/c.txt", b"cached", ttl=10)
    clock.advance(9)
    assert await copied._cache.exists("/c.txt") is True
    clock.advance(1)
    assert await copied._cache.exists("/c.txt") is False


@pytest.mark.asyncio
async def test_a_snapshot_takes_the_finished_jobs_another_workspace_ran():
    store = RAMWorkspaceStateStore()
    a, b = (
        Workspace(
            {"/m": RAMVFS()},
            workspace_id="shared",
            session_id="s",
            store=store,
        )
        for _ in range(2)
    )
    try:
        await a.shell("true &", session_id="s")
        await a.job_table.wait(1, "s")
        state = await to_state_dict(b)
        assert [j[JobKey.COMMAND] for j in state[StateKey.JOBS]] == ["true"]
    finally:
        await a.close()
        await b.close()


# A snapshot keeps the finished lines and processes, with each finished
# job's line, and a workspace loaded from it lists them under its own id,
# numbering new processes past them.
@pytest.mark.asyncio
async def test_a_snapshot_keeps_the_finished_lines_and_processes(track):
    src = track(Workspace({"/": RAMVFS()}, mode=MountMode.WRITE))
    await src.shell("true &")
    await src.job_table.wait(1, src.default_session_id)
    state = await to_state_dict(src)
    [line] = state[StateKey.LINES]
    assert (line["command"], line["state"]) == ("true &", "exited")
    [job] = state[StateKey.JOBS]
    assert job[JobKey.LINE] == line["id"]
    saved = sorted(
        int(p["id"].rsplit(":", 1)[1]) for p in state[StateKey.PROCESS_RECORDS]
    )
    assert saved
    restored = track(await Workspace.from_state(state))
    [kept] = await restored.lines()
    assert (kept.id.value, kept.command) == (line["id"], "true &")
    processes = await restored.processes()
    assert [p.pid for p in processes] == saved
    assert {p.id.workspace_id for p in processes} == {restored.workspace_id}
    [restored_job] = await restored.jobs()
    assert restored_job.line == kept.id
    pid = int((await restored.shell("true & echo $!")).stdout)
    assert pid > saved[-1]


@pytest.mark.asyncio
async def test_a_snapshot_leaves_out_a_killed_job_still_stopping():
    ws = Workspace({"/m": RAMVFS()})
    release = asyncio.Event()

    async def run(job: JobHandle) -> tuple[IOResult, ExecutionNode]:
        try:
            await asyncio.Event().wait()
        finally:
            await asyncio.shield(release.wait())
        return IOResult(), ExecutionNode()

    try:
        job = await ws.job_table.submit("deaf", run, "/")
        await asyncio.sleep(0)
        assert await ws.job_table.kill(job.id)
        assert (await to_state_dict(ws))[StateKey.JOBS] == []
        release.set()
        assert job.process is not None
        await job.process.join()
        assert len((await to_state_dict(ws))[StateKey.JOBS]) == 1
    finally:
        release.set()
        await ws.close()


# A prefix carries the label of what supplied its VFS, so the result
# copies and loads again.
@pytest.mark.asyncio
async def test_a_bare_override_of_another_class_carries_no_saved_label():
    slack = SlackVFS(SlackConfig(token="xoxb-secret"))
    state = await _saved_state({"/a": Mount(vfs=slack, vfs_ref="slack")})
    restored = await Workspace.from_state(state, mounts={"/a/": RAMVFS()})
    try:
        assert restored.mount("/a").vfs_ref is None
        again = await restored.copy()
        await again.close()
    finally:
        await restored.close()


@pytest.mark.asyncio
async def test_a_bare_override_of_the_saved_class_keeps_its_label():
    register_vfs("seeded", SeededRAM)
    state = await _saved_state(
        {"/a": Mount(vfs=build_vfs("seeded"), vfs_ref="seeded")}
    )
    restored = await Workspace.from_state(state, mounts={"/a": SeededRAM()})
    try:
        assert restored.mount("/a").vfs_ref == "seeded"
    finally:
        await restored.close()


class LiveRAM(RAMVFS):
    """A RAM VFS that asks to be handed back live."""

    def get_state(self) -> dict[str, Any]:
        return {**super().get_state(), VFSStateKey.NEEDS_OVERRIDE: True}


async def _root_on_live(live: type[RAMVFS] = LiveRAM) -> Workspace:
    state = await _saved_state({"/a": RAMVFS()})
    return await Workspace.from_state(state, mounts={"/": live()})


@pytest.mark.asyncio
async def test_a_vfs_rebuilt_through_its_label_keeps_the_label():
    register_vfs("notes", Notes)
    state = await _saved_state({"/a": Mount(vfs=SeededRAM(), vfs_ref="notes")})
    restored = await Workspace.from_state(state)
    try:
        assert isinstance(restored.mount("/a").vfs, Notes)
        assert restored.mount("/a").vfs_ref == "notes"
    finally:
        await restored.close()


class ConfigOnlyRAM(RAMVFS):
    """A live VFS whose state, like S3's, carries no content."""

    def get_state(self) -> dict[str, Any]:
        return {VFSStateKey.TYPE: "ram", VFSStateKey.NEEDS_OVERRIDE: True}

    def load_state(self, state: dict[str, Any]) -> None:
        return None


# The scratch root is restored like any other prefix: a copy hands back
# the live VFS it sits on, and it stays the scratch root.
@pytest.mark.asyncio
@pytest.mark.parametrize("live", [LiveRAM, ConfigOnlyRAM])
async def test_a_copy_shares_a_scratch_root_on_a_live_vfs(live):
    loaded = await _root_on_live(live)
    try:
        assert (await loaded.shell("echo hi > /f")).exit_code == 0
        copied = await loaded.copy()
        try:
            assert copied.mount("/").vfs is loaded.mount("/").vfs
            assert await (await copied.shell("cat /f")).stdout_str() == "hi\n"
            assert not copied.vfs.is_mounted("/tmp/x")
            rows = {
                m[MountKey.PREFIX]: m
                for m in (await to_state_dict(copied))[StateKey.MOUNTS]
            }
            assert rows["/"].get(MountKey.ANCHOR) is True
        finally:
            await copied.close()
    finally:
        await loaded.close()


@pytest.mark.asyncio
async def test_a_load_asks_for_a_scratch_root_on_a_live_vfs():
    loaded = await _root_on_live()
    try:
        state = await to_state_dict(loaded)
    finally:
        await loaded.close()
    with pytest.raises(ValueError, match=re.escape("for: ['/']. ")):
        await Workspace.from_state(state)


@pytest.mark.asyncio
async def test_an_override_for_the_scratch_root_keeps_it_the_scratch_root():
    state = await _saved_state({"/a": RAMVFS()})
    root = RAMVFS()
    restored = await Workspace.from_state(state, mounts={"/": root})
    try:
        assert restored.mount("/").vfs is root
        assert not restored.vfs.is_mounted("/tmp/x")
        rows = {
            m[MountKey.PREFIX]: m
            for m in (await to_state_dict(restored))[StateKey.MOUNTS]
        }
        assert rows["/"].get(MountKey.ANCHOR) is True
    finally:
        await restored.close()


# The scratch root keeps an index of its own across round trips; one it
# only inherits from the workspace is not saved, so it is never asked for.
@pytest.mark.asyncio
@pytest.mark.parametrize("route", ["copy", "load"])
async def test_the_scratch_roots_own_index_survives_a_round_trip(route):
    state = await _saved_state({"/a": RAMVFS()})
    index = IndexConfig(ttl=41)
    loaded = await Workspace.from_state(
        state, mounts={"/": Mount(vfs=RAMVFS(), index=index)}
    )
    try:
        if route == "copy":
            restored = await loaded.copy()
        else:
            restored = await Workspace.from_state(await to_state_dict(loaded))
    finally:
        await loaded.close()
    try:
        assert restored.mount("/").index_config == index
    finally:
        await restored.close()


@pytest.mark.asyncio
async def test_a_scratch_root_marker_off_the_root_is_ignored():
    state = await _saved_state({"/data": RAMVFS()})
    rows = {m[MountKey.PREFIX]: m for m in state[StateKey.MOUNTS]}
    rows["/data/"][MountKey.ANCHOR] = True
    del rows["/"][MountKey.ANCHOR]
    assert not build_mount_args(state, None, None).anchored


@pytest.mark.asyncio
async def test_a_ram_capacity_round_trips_through_state_copy_and_load():
    ws = Workspace({"/a": Mount(RAMVFS(capacity=10), mode=MountMode.WRITE)})
    try:
        state = await to_state_dict(ws)
        restored = await Workspace.from_state(state)
        copied = await ws.copy()
        for other in (restored, copied):
            try:
                vfs = other.mount("/a/").vfs
                assert isinstance(vfs, RAMVFS)
                assert vfs.usage is not None and vfs.usage.limit == 10
                await other.vfs.write("/a/f", b"12345678")
                with pytest.raises(QuotaExceededError):
                    await other.vfs.write("/a/g", b"123")
            finally:
                await other.close()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_restoring_a_ram_capacity_uses_the_mount_size_parser(track):
    state = await _saved_state({"/": RAMVFS()})
    mount = state[StateKey.MOUNTS][0]
    mount[MountKey.VFS_STATE][VFSStateKey.CONFIG] = {"capacity": "1K"}
    restored = track(await Workspace.from_state(state))
    await restored.vfs.write("/full", b"x" * 1024)
    with pytest.raises(QuotaExceededError):
        await restored.vfs.write("/extra", b"x")
    mount[MountKey.VFS_STATE][VFSStateKey.CONFIG] = {"capacity": "bad"}
    with pytest.raises(VFSConfigError, match="capacity must be a size"):
        await Workspace.from_state(state)


@pytest.mark.asyncio
async def test_an_override_brings_its_own_capacity():
    ws = Workspace({"/a": Mount(RAMVFS(capacity=10), mode=MountMode.WRITE)})
    try:
        await ws.vfs.write("/a/f", b"x" * 8)
        state = await to_state_dict(ws)
    finally:
        await ws.close()
    smaller = RAMVFS(capacity=1)
    uncapped = RAMVFS()
    over = await Workspace.from_state(state, mounts={"/a": smaller})
    free = await Workspace.from_state(state, mounts={"/a": uncapped})
    try:
        assert await over.vfs.read("/a/f") == b"x" * 8
        with pytest.raises(QuotaExceededError):
            await over.vfs.write("/a/g", b"1")
        await free.vfs.write("/a/g", b"y" * 100)
        assert uncapped.usage is None
    finally:
        await over.close()
        await free.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "cache, limit",
    [(None, 0), (CacheConfig(limit="1MB"), 1048576)],
    ids=["none", "kept"],
)
async def test_a_rebuilt_workspace_keeps_the_cache_it_had(track, cache, limit):
    # The saved limit rebuilds the cache, through a copy and a load alike:
    # a workspace that had none keeps no file content, and one that had a
    # cache keeps as much as it did.
    ws = track(Workspace({"/d": RAMVFS()}, cache=cache))
    state = await to_state_dict(ws)
    loaded = track(await Workspace.from_state(state))
    copied = track(await ws.copy())
    assert loaded.cache.cache_limit == limit
    assert copied.cache.cache_limit == limit


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "cache, kept",
    [
        (None, []),
        (CacheConfig(limit=8), ["b"]),
        (CacheConfig(limit="1MB"), ["a", "b"]),
    ],
    ids=["none", "smaller", "larger"],
)
async def test_a_restore_in_place_keeps_what_the_target_cache_holds(
    track, cache, kept
):
    # Applied to a workspace already built, the saved entries meet that
    # workspace's own cache: one with none keeps no file content, a smaller
    # one keeps the newest that fit, and the saved drain, larger than
    # either, is not forced on them.
    source = track(
        Workspace(
            {"/d": RAMVFS()},
            cache=CacheConfig(limit="1MB", max_drain_bytes=1048576),
        )
    )
    await source.cache.set("a", b"x" * 6)
    await source.cache.set("b", b"y" * 6)
    state = await to_state_dict(source)
    target = track(Workspace({"/d": RAMVFS()}, cache=cache))
    await apply_state_dict(target, state)
    assert [k for k in ("a", "b") if await target.cache.get(k)] == kept
    assert target.cache.cache_size == 6 * len(kept)
    assert target.max_drain_bytes is None


@pytest.mark.asyncio
async def test_a_restore_in_place_drops_a_copy_it_cannot_replace(track):
    # The saved entry does not fit the target, so the target's own older
    # copy of that key goes too: the restore leaves a miss, never the bytes
    # the snapshot replaced.
    source = track(Workspace({"/d": RAMVFS()}, cache=CacheConfig(limit="1MB")))
    await source.cache.set("a", b"x" * 9)
    state = await to_state_dict(source)
    target = track(Workspace({"/d": RAMVFS()}, cache=CacheConfig(limit=8)))
    await target.cache.set("a", b"old")
    await apply_state_dict(target, state)
    assert await target.cache.get("a") is None
    assert target.cache.cache_size == 0


@pytest.mark.asyncio
async def test_a_rebuilt_workspace_keeps_its_body_limit():
    ws = Workspace({"/d": RAMVFS()}, max_memory=None, max_body_bytes="2MB")
    try:
        state = await to_state_dict(ws)
        assert state[StateKey.MAX_BODY_BYTES] == 2097152
        assert build_mount_args(state).max_body_bytes == 2097152
        copied = await ws.copy()
        try:
            assert copied.registry.body_limit == 2097152
        finally:
            await copied.close()
    finally:
        await ws.close()
