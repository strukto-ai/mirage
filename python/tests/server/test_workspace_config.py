import asyncio
import dataclasses
import threading
from unittest.mock import AsyncMock

import pytest

from mirage import Connection
from mirage import config as config_module
from mirage.commands.cli.mcp import MCPToolsError
from mirage.config import load_config
from mirage.policy import Decision, Outcome
from mirage.secrets.types import ResolvedSecret
from mirage.server.constants import WORKSPACE_CONFIG_CANDIDATES
from mirage.server.workspace_config import (
    build_workspace_from_config,
    resolve_workspace_config,
)
from mirage.workspace.workspace import Workspace
from tests.fixtures.mcp_server import TITLE, TOKEN, served_mcp
from tests.fixtures.mcp_stdio import LocalMachine, stdio_server

MINIMAL = "mounts:\n  /:\n    vfs: ram\n    mode: WRITE\n"


@pytest.fixture
def tree(tmp_path):
    root = tmp_path.resolve()
    (root / ".mirage").mkdir()
    (root / ".mirage" / "workspace.yaml").write_text(MINIMAL)
    (root / "other.yaml").write_text(MINIMAL)
    return root


def test_explicit_path_wins(tree):
    assert (
        resolve_workspace_config("other.yaml", cwd=tree).name == "other.yaml"
    )


def test_explicit_missing_path_raises(tree):
    with pytest.raises(FileNotFoundError, match="config not found"):
        resolve_workspace_config("nope.yaml", cwd=tree)


def test_env_name_is_consulted(tree):
    found = resolve_workspace_config(
        cwd=tree, env={"MIRAGE_CONFIG": "other.yaml"}
    )
    assert found.name == "other.yaml"


def test_env_names_are_tried_in_order(tree):
    found = resolve_workspace_config(
        cwd=tree,
        env={"MIRAGE_CONFIG": "other.yaml"},
        env_names=("MIRAGE_MCP_CONFIG", "MIRAGE_CONFIG"),
    )
    assert found.name == "other.yaml"


def test_explicit_path_beats_env(tree):
    (tree / "explicit.yaml").write_text(MINIMAL)
    found = resolve_workspace_config(
        "explicit.yaml", cwd=tree, env={"MIRAGE_CONFIG": "other.yaml"}
    )
    assert found.name == "explicit.yaml"


def test_walks_up_from_a_subdirectory(tree):
    deep = tree / "a" / "b" / "c"
    deep.mkdir(parents=True)
    found = resolve_workspace_config(cwd=deep, env={})
    assert found == tree / ".mirage" / "workspace.yaml"


def test_candidate_order_prefers_dot_mirage(tmp_path):
    root = tmp_path.resolve()
    (root / ".mirage").mkdir()
    (root / ".mirage" / "workspace.yaml").write_text(MINIMAL)
    (root / "mirage.yaml").write_text(MINIMAL)
    found = resolve_workspace_config(cwd=root, env={})
    assert found.parent.name == ".mirage"


def test_every_candidate_is_found(tmp_path):
    for candidate in WORKSPACE_CONFIG_CANDIDATES:
        root = (tmp_path / candidate.replace("/", "_")).resolve()
        target = root / candidate
        target.parent.mkdir(parents=True)
        target.write_text(MINIMAL)
        assert resolve_workspace_config(cwd=root, env={}) == target


def test_no_config_anywhere_raises(tmp_path):
    with pytest.raises(FileNotFoundError, match="No Mirage workspace config"):
        resolve_workspace_config(cwd=(tmp_path / "empty").resolve(), env={})


def test_missing_config_message_names_the_env_vars(tmp_path):
    empty = (tmp_path / "empty2").resolve()
    empty.mkdir()
    with pytest.raises(FileNotFoundError, match="MIRAGE_MCP_CONFIG or"):
        resolve_workspace_config(
            cwd=empty, env={}, env_names=("MIRAGE_MCP_CONFIG", "MIRAGE_CONFIG")
        )


@pytest.mark.asyncio
async def test_build_workspace_from_config(tree):
    ws = await build_workspace_from_config(tree / "other.yaml")
    try:
        await ws.vfs.write("/a.txt", b"hi")
        assert await ws.vfs.read("/a.txt") == b"hi"
        assert ws.workspace_id
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_yaml_binds_only_the_accounts_supplied_by_each_host(tree):
    path = tree / "workspace.yaml"
    path.write_text("""\
mounts:
  /bases:
    vfs: airtable
    connection: work
    config: {base_ids: [appExample]}
tools:
  airtable:
    source: {cli: airtable}
    connection: work
    interfaces: {cli: true, mcp: true, code_mode: true}
""")
    config = load_config(path)
    for token in ("first-host", "second-host"):
        accounts = {"work": Connection("airtable", {"token": token})}
        ws = await build_workspace_from_config(config, connections=accounts)
        try:
            mount = ws.mount("/bases").vfs.config
            tool = ws.clis()["airtable"].config
            assert mount.token.get_secret_value() == token
            assert tool.token.get_secret_value() == token
            assert mount.base_ids == ["appExample"] and tool.base_ids is None
        finally:
            await ws.close()
    with pytest.raises(ValueError, match="unknown connection"):
        await build_workspace_from_config(config)


@pytest.mark.asyncio
@pytest.mark.parametrize("pointer", [False, True])
async def test_local_connection_is_resolved_once_for_every_consumer(
    tree, monkeypatch, pointer
):
    token = "local-credential"
    fetch = AsyncMock(return_value=ResolvedSecret(fields={"TOKEN": token}))
    monkeypatch.setattr("mirage.secrets.sources.fetch_secret", fetch)
    monkeypatch.setenv("TOKEN", token)
    credential = "{from: env, key: TOKEN}" if pointer else "${TOKEN}"
    path = tree / "workspace.yaml"
    path.write_text(
        "connections:\n  work:\n    type: airtable\n    token: "
        + credential
        + """
mounts:
  /bases:
    connection: work
    config: {base_ids: [appExample]}
tools:
  airtable:
    source: {cli: airtable}
    connection: work
"""
    )
    cfg = load_config(path)
    assert token not in repr(cfg)
    assert "connections" not in cfg.model_dump()
    assert cfg.mounts["/bases"].vfs is None
    with pytest.raises(ValueError, match="both in config and by the host"):
        await build_workspace_from_config(
            cfg,
            connections={"work": Connection("airtable", {"token": "other"})},
        )
    fetch.assert_not_awaited()
    ws = await build_workspace_from_config(cfg)
    try:
        assert ws.mount("/bases").vfs.config.token.get_secret_value() == token
        assert ws.clis()["airtable"].config.token.get_secret_value() == token
        await ws.remove_tool("airtable")
        await ws.add_tools(
            {
                "new-airtable": {
                    "source": {"cli": "airtable"},
                    "connection": "work",
                }
            }
        )
        assert (
            ws.clis()["new-airtable"].config.token.get_secret_value() == token
        )
        assert fetch.await_count == int(pointer)
        assert cfg.mounts["/bases"].vfs is None
    finally:
        await ws.close()


ASKS = MINIMAL + (
    "profiles:\n  default:\n    commands:\n      rm:\n"
    "        decision: ask\n        reason: sign-off\n"
)


@pytest.mark.asyncio
async def test_an_ask_handler_answers_the_yaml_rules(tmp_path):
    path = tmp_path / "asks.yaml"
    path.write_text(ASKS)
    seen: list[Decision] = []

    async def allow(record: Decision) -> Decision:
        seen.append(record)
        return dataclasses.replace(record, outcome=Outcome.ALLOW)

    ws = await build_workspace_from_config(path, on_ask=allow)
    try:
        await ws.vfs.write("/a.txt", b"hi")
        result = await ws.shell("rm /a.txt")
        assert result.exit_code == 0
        assert [record.command for record in seen] == ["rm"]
        assert seen[0].reason == "sign-off"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_canceled_build_closes_the_mounts_it_made(
    tmp_path, monkeypatch
):
    config = tmp_path / "fuse.yaml"
    config.write_text(
        "mounts:\n  /:\n    vfs: ram\n    mode: WRITE\n    backend: fuse\n"
    )
    mounting = threading.Event()
    release = threading.Event()
    closed = []

    def add_fuse_mount(self, prefix, mountpoint=None, backend=None):
        mounting.set()
        release.wait(5)
        return "/mnt"

    async def close(self):
        closed.append(self)

    monkeypatch.setattr(Workspace, "add_fuse_mount", add_fuse_mount)
    monkeypatch.setattr(Workspace, "close", close)
    build = asyncio.create_task(build_workspace_from_config(config))
    await asyncio.to_thread(mounting.wait, 5)
    build.cancel()
    release.set()
    with pytest.raises(asyncio.CancelledError):
        await build
    assert len(closed) == 1


@pytest.mark.asyncio
async def test_a_yaml_mcp_entry_builds_its_cli(tmp_path, monkeypatch):
    monkeypatch.setenv("FX_TOKEN", TOKEN)
    async with served_mcp() as fake:
        path = tmp_path / "ws.yaml"
        path.write_text(
            "mounts: {}\n"
            "tools:\n"
            "  fx:\n"
            f"    source: {{mcp: {fake.url}}}\n"
            "    interfaces: {cli: true}\n"
            "    config:\n"
            "      auth: {type: bearer, token: {from: env, key: FX_TOKEN}}\n"
        )
        ws = await build_workspace_from_config(path)
        try:
            result = await ws.shell("fx --help")
        finally:
            await ws.close()
    assert result.exit_code == 0
    assert TITLE in result.stdout.decode()


@pytest.mark.asyncio
async def test_a_yaml_mcp_command_starts_once_its_machine_is_remembered(
    tmp_path, monkeypatch
):
    machines: list[LocalMachine] = []

    def built(name, entry):
        machines.append(LocalMachine(name))
        return machines[-1], None

    monkeypatch.setattr(config_module, "build_entry", built)
    config = load_config(
        {
            "mounts": {},
            "machines": {"box": {"provider": "docker", "container": "box"}},
            "tools": {
                "loud": {
                    "source": {"mcp": stdio_server(tmp_path)},
                    "machine": "box",
                    "interfaces": {"cli": True},
                }
            },
        }
    )
    ws = await build_workspace_from_config(config)
    try:
        result = await ws.shell("loud shout --text hi")
        assert (await result.stdout_str(), result.exit_code) == ("HI\n", 0)
    finally:
        await ws.close()
    assert [machine.events for machine in machines] == [
        ["memory", "pipe", "pipe"]
    ]


@pytest.mark.asyncio
async def test_a_failed_yaml_mcp_command_closes_the_workspace(
    tmp_path, monkeypatch
):
    closed: list[Workspace] = []
    close = Workspace.close

    async def closing(self):
        closed.append(self)
        await close(self)

    monkeypatch.setattr(
        config_module,
        "build_entry",
        lambda name, entry: (LocalMachine(name), None),
    )
    monkeypatch.setattr(Workspace, "close", closing)
    config = load_config(
        {
            "mounts": {},
            "machines": {"box": {"provider": "docker", "container": "box"}},
            "tools": {
                "gone": {
                    "source": {"mcp": {"command": str(tmp_path / "gone")}},
                    "machine": "box",
                }
            },
        }
    )
    with pytest.raises(MCPToolsError, match=r"^tools\.gone: "):
        await build_workspace_from_config(config)
    assert len(closed) == 1
