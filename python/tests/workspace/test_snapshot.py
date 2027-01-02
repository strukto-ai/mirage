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
import importlib.metadata
import io
import json
import tarfile

import pytest
from pydantic import BaseModel, SecretStr

from mirage.cache.file.config import CacheConfig
from mirage.commands.cli.builtin.gws import GWS
from mirage.commands.cli.mcp import mcp_cli
from mirage.commands.cli.mcp.types import MCPSource
from mirage.commands.cli.openapi import openapi_cli
from mirage.commands.cli.specs import register_cli_spec, unregister_cli_spec
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.spec.types import CommandSpec
from mirage.commands.types import Context
from mirage.core.google.config import GoogleConfig
from mirage.io import IOResult
from mirage.policy.base import Policy
from mirage.policy.types import CommandContext, Deny
from mirage.runtime.python.monty.runtime import MontyRuntime
from mirage.runtime.table import NAMED, register_runtime
from mirage.runtime.types import ScriptSource
from mirage.types import Limit, MountMode, ReadPolicy, ReadSpec
from mirage.vfs.box import BoxConfig, BoxVFS
from mirage.vfs.disk import DiskVFS
from mirage.vfs.gdrive.config import GoogleDriveConfig
from mirage.vfs.ram import RAMVFS
from mirage.vfs.s3 import S3VFS, S3Config
from mirage.vfs.secrets import REDACTED_SECRET
from mirage.workspace import Workspace
from mirage.workspace.mount import Mount
from mirage.workspace.snapshot import to_state_dict
from mirage.workspace.snapshot.constants import FORMAT_VERSION
from mirage.workspace.snapshot.keys import ScriptKey, StateKey, ToolKey
from tests.fixtures.graphql_server import TOKEN as GRAPHQL_TOKEN
from tests.fixtures.graphql_server import served_graphql
from tests.fixtures.mcp_server import API_KEY, TITLE, TOKEN, served_mcp
from tests.fixtures.mcp_stdio import LocalMachine, stdio_server
from tests.fixtures.openapi_server import TITLE as OPENAPI_TITLE
from tests.fixtures.openapi_server import served_openapi


def _load(*args, **kwargs):
    return asyncio.run(Workspace.load(*args, **kwargs))


def _seed(ws, mount: str = "/m") -> None:
    async def _do():
        await ws.shell(f"echo hello > {mount}/a.txt")
        await ws.shell(
            f"mkdir -p {mount}/sub && echo world > {mount}/sub/b.txt"
        )

    asyncio.run(_do())


def _read(ws, path: str) -> str:
    async def _do():
        r = await ws.shell(f"cat {path}")
        return await r.stdout_str()

    return asyncio.run(_do())


# ── RAM round trip ──────────────────────────────────────────────────


def test_save_load_ram_round_trip(tmp_path):
    src = Workspace({"/m": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE)
    _seed(src)
    snap = tmp_path / "ram.tar"
    asyncio.run(src.snapshot(snap))
    assert snap.exists() and snap.stat().st_size > 0

    dst = _load(snap)
    assert _read(dst, "/m/a.txt") == "hello\n"
    assert _read(dst, "/m/sub/b.txt") == "world\n"


def test_the_scratch_root_stays_the_anchor_across_a_round_trip(tmp_path):
    # The root the workspace adds when nothing claims / keeps its files
    # and its mode, and stays the anchor, so `with ws:` still leaves the
    # host its paths after a copy or a load.
    src = Workspace({"/m": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE)
    asyncio.run(src.vfs.write("/notes.txt", b"scratch"))
    snap = tmp_path / "anchor.tar"
    asyncio.run(src.snapshot(snap))

    for dst in (asyncio.run(src.copy()), _load(snap)):
        assert not dst.vfs.is_mounted("/tmp/x.txt")
        assert _read(dst, "/notes.txt") == "scratch"
        asyncio.run(dst.vfs.write("/more.txt", b"m"))


def test_a_read_only_scratch_root_copies_read_only():
    src = Workspace({"/m": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.READ)
    dst = asyncio.run(src.copy())
    assert dst.registry.root_mount is not None
    assert dst.registry.root_mount.mode == MountMode.READ


def test_history_survives_snapshot_round_trip(tmp_path):
    src = Workspace({"/m": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE)
    asyncio.run(src.shell("echo one"))
    asyncio.run(src.shell("echo two"))
    assert len(asyncio.run(src.history())) == 4
    snap = tmp_path / "history.tar"
    asyncio.run(src.snapshot(snap))

    dst = _load(snap)
    entries = asyncio.run(dst.history())
    assert [e.get("command", e.get("stdout")) for e in entries] == [
        "echo one",
        "one\n",
        "echo two",
        "two\n",
    ]


def test_from_state_rebuilds_in_process_without_tar():
    src = Workspace({"/m": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE)
    _seed(src)

    dst = asyncio.run(Workspace.from_state(asyncio.run(to_state_dict(src))))
    assert _read(dst, "/m/a.txt") == "hello\n"
    assert _read(dst, "/m/sub/b.txt") == "world\n"


def test_save_load_ram_compressed_gz(tmp_path):
    src = Workspace({"/m": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE)
    _seed(src)
    snap = tmp_path / "ram.tar.gz"
    asyncio.run(src.snapshot(snap, compress="gz"))

    dst = _load(snap)
    assert _read(dst, "/m/a.txt") == "hello\n"


# ── Disk round trip ────────────────────────────────────────────────


def test_save_load_disk_round_trip(tmp_path):
    src_root = tmp_path / "src"
    src_root.mkdir()
    src = Workspace(
        {"/m": (DiskVFS(root=str(src_root)), MountMode.WRITE)},
        mode=MountMode.WRITE,
    )
    _seed(src)
    snap = tmp_path / "disk.tar"
    asyncio.run(src.snapshot(snap))

    dst = _load(snap)
    assert _read(dst, "/m/a.txt") == "hello\n"
    assert _read(dst, "/m/sub/b.txt") == "world\n"


def test_save_load_disk_with_override_root(tmp_path):
    src_root = tmp_path / "src"
    src_root.mkdir()
    src = Workspace(
        {"/m": (DiskVFS(root=str(src_root)), MountMode.WRITE)},
        mode=MountMode.WRITE,
    )
    _seed(src)
    snap = tmp_path / "disk.tar"
    asyncio.run(src.snapshot(snap))

    dst_root = tmp_path / "dst"
    dst_root.mkdir()
    dst = _load(snap, mounts={"/m": DiskVFS(root=str(dst_root))})
    assert (dst_root / "a.txt").read_bytes() == b"hello\n"
    assert (dst_root / "sub" / "b.txt").read_bytes() == b"world\n"
    assert _read(dst, "/m/a.txt") == "hello\n"


# ── redacted secret override enforcement ─────────────────────────────


def test_redacted_secret_missing_vfs_raises(tmp_path):
    cfg = S3Config(
        bucket="b",
        region="us-east-1",
        aws_access_key_id="AKIA-LEAK",
        aws_secret_access_key="SECRET-LEAK",
    )
    src = Workspace(
        {"/s3": (S3VFS(cfg), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    snap = tmp_path / "s3.tar"
    asyncio.run(src.snapshot(snap))

    with pytest.raises(ValueError, match=r"mounts="):
        _load(snap)


def test_redacted_secret_lists_all_missing(tmp_path):
    src = Workspace(
        {
            "/ram": (RAMVFS(), MountMode.WRITE),
            "/s3a": (
                S3VFS(
                    S3Config(
                        bucket="a",
                        region="us-east-1",
                        aws_access_key_id="x",
                        aws_secret_access_key="x",
                    )
                ),
                MountMode.WRITE,
            ),
            "/s3b": (
                S3VFS(
                    S3Config(
                        bucket="b",
                        region="us-east-1",
                        aws_access_key_id="x",
                        aws_secret_access_key="x",
                    )
                ),
                MountMode.WRITE,
            ),
        },
        mode=MountMode.WRITE,
    )
    snap = tmp_path / "two-s3.tar"
    asyncio.run(src.snapshot(snap))

    with pytest.raises(ValueError) as ei:
        _load(snap)
    msg = str(ei.value)
    assert "/s3a" in msg
    assert "/s3b" in msg


def test_s3_without_inline_secret_loads_without_override(tmp_path):
    cfg = S3Config(bucket="b", region="us-east-1", aws_profile="dev")
    src = Workspace(
        {"/s3": (S3VFS(cfg), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    snap = tmp_path / "s3-profile.tar"
    asyncio.run(src.snapshot(snap))

    dst = _load(snap)
    mount = dst._registry.mount_for("/s3/")
    assert isinstance(mount.vfs, S3VFS)
    assert mount.vfs.config.aws_profile == "dev"


# ── cred redaction in raw bytes ─────────────────────────────────────


def test_no_real_creds_in_tar_bytes(tmp_path):
    cfg = S3Config(
        bucket="b",
        region="us-east-1",
        aws_access_key_id="AKIA-OBVIOUS-LEAK",
        aws_secret_access_key="SECRET-OBVIOUS-LEAK",
    )
    src = Workspace(
        {"/s3": (S3VFS(cfg), MountMode.WRITE)}, mode=MountMode.WRITE
    )
    snap = tmp_path / "s3.tar"
    asyncio.run(src.snapshot(snap))

    raw = snap.read_bytes()
    assert b"AKIA-OBVIOUS-LEAK" not in raw
    assert b"SECRET-OBVIOUS-LEAK" not in raw
    assert b"<REDACTED>" in raw


# ── manifest validity ──────────────────────────────────────────────


def test_manifest_is_valid_json(tmp_path):
    src = Workspace({"/m": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE)
    _seed(src)
    snap = tmp_path / "snap.tar"
    asyncio.run(src.snapshot(snap))

    with tarfile.open(snap, "r") as tar:
        f = tar.extractfile("manifest.json")
        manifest = json.loads(f.read().decode("utf-8"))
    assert manifest["version"] == FORMAT_VERSION
    assert "mounts" in manifest
    assert "cache" in manifest


def test_disk_files_extractable_from_tar(tmp_path):
    src_root = tmp_path / "src"
    src_root.mkdir()
    src = Workspace(
        {"/m": (DiskVFS(root=str(src_root)), MountMode.WRITE)},
        mode=MountMode.WRITE,
    )
    _seed(src)
    snap = tmp_path / "disk.tar"
    asyncio.run(src.snapshot(snap))

    extract = tmp_path / "extract"
    extract.mkdir()
    with tarfile.open(snap, "r") as tar:
        for member in tar.getmembers():
            if member.name.startswith("mounts/0/files/"):
                tar.extract(member, extract, filter="data")
    assert (extract / "mounts/0/files/a.txt").read_bytes() == b"hello\n"
    assert (extract / "mounts/0/files/sub/b.txt").read_bytes() == b"world\n"


# ── path-traversal defense ─────────────────────────────────────────


def test_load_rejects_path_traversal_in_blob_ref(tmp_path):
    snap = tmp_path / "bad.tar"
    manifest = {
        "version": 1,
        "mirage_version": "0.1.0",
        "default_session_id": "default",
        "sessions": [],
        "history": None,
        "mounts": [
            {
                "index": 0,
                "prefix": "/m",
                "mode": "WRITE",
                "consistency": "LAZY",
                "vfs_class": "mirage.vfs.ram.RAMVFS",
                "vfs_state": {
                    "type": "ram",
                    "files": {"/x": {"__file": "../../etc/passwd"}},
                    "dirs": [],
                    "modified": {},
                },
            }
        ],
        "cache": {"limit": 0, "max_drain_bytes": None, "entries": []},
        "jobs": [],
    }
    with tarfile.open(snap, "w") as tar:
        data = json.dumps(manifest).encode("utf-8")
        info = tarfile.TarInfo(name="manifest.json")
        info.size = len(data)
        import io as _io

        tar.addfile(info, _io.BytesIO(data))

    with pytest.raises(ValueError, match="Unsafe blob path"):
        _load(snap)


# ── copy ───────────────────────────────────────────────────────────


def test_workspace_copy_independence_ram():
    src = Workspace({"/m": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE)
    asyncio.run(src.shell("echo hi > /m/a.txt"))

    cp = asyncio.run(src.copy())
    asyncio.run(cp.shell("echo bye > /m/a.txt"))

    assert _read(src, "/m/a.txt") == "hi\n"
    assert _read(cp, "/m/a.txt") == "bye\n"


def test_workspace_copy_preserves_max_drain_bytes():
    src = Workspace(
        {"/m": (RAMVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        cache=CacheConfig(),
    )
    src.max_drain_bytes = 1234
    cp = asyncio.run(src.copy())
    assert cp.max_drain_bytes == 1234


@pytest.mark.asyncio
async def test_copy_keeps_profiles_and_the_default_profile():
    src = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.WRITE,
        profiles={
            "ro": {
                "commands": {"rm": {"decision": "deny", "reason": "read-only"}}
            }
        },
        profile="ro",
    )
    cp = await src.copy()
    try:
        assert (await cp.shell("touch /data/a; rm /data/a")).exit_code == 126
        cp.create_session("named", profile="ro")
        assert (
            await cp.shell("rm /data/a", session_id="named")
        ).exit_code == 126
    finally:
        await cp.close()
        await src.close()


# A load built its workspace with no profile table: every restored session
# lost its hides and rules, and one created afterwards ran unconfined. Each
# session now lands as its table recorded it, an inline document included,
# and the table and the limits are the loaded workspace's own.
@pytest.mark.asyncio
async def test_load_keeps_inline_documents_limits_and_the_default_profile():
    src = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.WRITE,
        profiles={
            "default": {"commands": {"rm": "deny"}},
            "ro": {"paths": {"hide": ["/data/secrets"]}},
        },
        command_limits={"cat": Limit(max_bytes=2)},
    )
    tar = io.BytesIO()
    try:
        seeded = await src.shell("mkdir /data/secrets; echo hello > /data/a")
        assert seeded.exit_code == 0
        src.create_session(
            "agent", profile="ro", permissions={"paths": {"hide": ["/data/a"]}}
        )
        await src.snapshot(tar)
    finally:
        await src.close()
    tar.seek(0)
    loaded = await Workspace.load(tar)
    try:
        listed = await loaded.shell("ls /data", session_id="agent")
        assert (listed.exit_code, listed.stdout) == (0, b"")
        assert loaded.get_session("agent").profile == "ro"
        capped = await loaded.shell("cat /data/a")
        assert capped.stdout == b"he"
        loaded.create_session("later")
        refused = await loaded.shell("rm /data/a", session_id="later")
        assert refused.exit_code == 126
    finally:
        await loaded.close()


# ── state dict shape ───────────────────────────────────────────────


def test_to_state_dict_shape():
    ws = Workspace({"/m": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE)
    state = asyncio.run(to_state_dict(ws))
    assert state["version"] == FORMAT_VERSION
    assert state["mirage_version"] == importlib.metadata.version("mirage-ai")
    assert state["mirage_version"] != "unknown"
    assert isinstance(state["mounts"], list)
    assert state["cache"]["entries"] == []
    assert state["jobs"] == []


def test_snapshot_round_trip_no_sync_policy(tmp_path):
    ws = Workspace({"/data": RAMVFS()})
    target = tmp_path / "snap.tar"
    asyncio.run(ws.snapshot(str(target)))
    restored = _load(str(target))
    assert restored is not None


# ── filenames with spaces / unicode ───────────────────────────────


def test_ram_round_trip_filenames_with_spaces(tmp_path):
    src = Workspace({"/m": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE)
    src._registry.mount_for("/m/").vfs._store.files["/my file.txt"] = (
        b"with spaces"
    )
    src._registry.mount_for("/m/").vfs._store.files[
        "/dir with space/data.txt"
    ] = b"nested with space"
    src._registry.mount_for("/m/").vfs._store.files["/数据.txt"] = (
        "你好".encode()
    )

    snap = tmp_path / "spaces.tar"
    asyncio.run(src.snapshot(snap))
    dst = _load(snap)

    files = dst._registry.mount_for("/m/").vfs._store.files
    assert files["/my file.txt"] == b"with spaces"
    assert files["/dir with space/data.txt"] == b"nested with space"
    assert files["/数据.txt"].decode() == "你好"


def test_disk_round_trip_filenames_with_spaces(tmp_path):
    src_root = tmp_path / "src"
    src_root.mkdir()
    (src_root / "my file.txt").write_bytes(b"hello space")
    (src_root / "dir with space").mkdir()
    (src_root / "dir with space" / "data.txt").write_bytes(b"deep space")
    (src_root / "数据.txt").write_bytes("你好".encode())

    src = Workspace(
        {"/m": (DiskVFS(root=str(src_root)), MountMode.WRITE)},
        mode=MountMode.WRITE,
    )
    snap = tmp_path / "disk-spaces.tar"
    asyncio.run(src.snapshot(snap))

    dst_root = tmp_path / "dst"
    dst_root.mkdir()
    _load(snap, mounts={"/m": DiskVFS(root=str(dst_root))})
    assert (dst_root / "my file.txt").read_bytes() == b"hello space"
    assert (
        dst_root / "dir with space" / "data.txt"
    ).read_bytes() == b"deep space"
    assert (dst_root / "数据.txt").read_bytes().decode() == "你好"


def test_is_safe_blob_path_allows_spaces_and_unicode():
    from mirage.workspace.snapshot import is_safe_blob_path

    assert is_safe_blob_path("my file.txt")
    assert is_safe_blob_path("dir with space/data.txt")
    assert is_safe_blob_path("数据.txt")
    assert not is_safe_blob_path("../etc/passwd")
    assert not is_safe_blob_path("/abs/path")
    assert not is_safe_blob_path("")
    assert not is_safe_blob_path("foo/../bar")
    assert not is_safe_blob_path("foo\x00bar")


# ── Redis round trip ───────────────────────────────────────────────


@pytest.mark.skipif(
    not __import__("os").environ.get("REDIS_URL"), reason="REDIS_URL not set"
)
def test_redis_round_trip_filenames_with_spaces(tmp_path):
    import os
    import uuid

    import redis as sync_redis

    from mirage.vfs.redis import RedisVFS

    redis_url = os.environ["REDIS_URL"]
    src_prefix = f"mirage:test:src:{uuid.uuid4().hex}:"
    dst_prefix = f"mirage:test:dst:{uuid.uuid4().hex}:"

    sc = sync_redis.Redis.from_url(redis_url)
    sc.set(f"{src_prefix}file:/my file.txt", b"hello space")
    sc.set(f"{src_prefix}file:/dir with space/data.txt", b"deep space")
    sc.sadd(f"{src_prefix}dir", "/dir with space")
    sc.close()

    src = Workspace(
        {
            "/m": (
                RedisVFS(url=redis_url, key_prefix=src_prefix),
                MountMode.WRITE,
            )
        },
        mode=MountMode.WRITE,
    )
    snap = tmp_path / "redis-spaces.tar"
    asyncio.run(src.snapshot(snap))

    dst_vfs = RedisVFS(url=redis_url, key_prefix=dst_prefix)
    _load(snap, mounts={"/m": dst_vfs})

    sc = sync_redis.Redis.from_url(redis_url)
    try:
        assert sc.get(f"{dst_prefix}file:/my file.txt") == b"hello space"
        assert (
            sc.get(f"{dst_prefix}file:/dir with space/data.txt")
            == b"deep space"
        )
    finally:
        for prefix in (src_prefix, dst_prefix):
            for key in sc.scan_iter(f"{prefix}*"):
                sc.delete(key)
        sc.close()


class _CliCfg(BaseModel):
    token: SecretStr
    channel: str = "general"


async def _cli_echo(client, paths, texts, ctx: Context):
    return (
        f"tok={client.config.token.get_secret_value()}\n".encode(),
        IOResult(),
    )


_CLI_SPEC = CLI(
    spec=CommandSpec(name="snapcli", subcommands=(CommandSpec(name="run"),)),
    handlers={"run": CLIHandler(fn=_cli_echo)},
    config_model=_CliCfg,
)


@pytest.mark.asyncio
async def test_cli_registry_snapshots_with_redacted_config():
    register_cli_spec(_CLI_SPEC)
    try:
        ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
        ws.register_cli(
            "snapcli", _CLI_SPEC, config={"token": "sek", "channel": "eng"}
        )
        state = await to_state_dict(ws)
        entry = state[StateKey.TOOLS][0]
        assert entry[ToolKey.NAME] == "snapcli"
        assert entry[ToolKey.SPEC] == "snapcli"
        assert entry[ToolKey.CONFIG] == {
            "token": REDACTED_SECRET,
            "channel": "eng",
        }

        with pytest.raises(ValueError, match="tools= must include"):
            await Workspace.from_state(state)

        ws2 = await Workspace.from_state(
            state, tools={"snapcli": {"token": "sek2", "channel": "eng"}}
        )
        io = await ws2.shell("snapcli run")
        assert io.exit_code == 0
        assert io.stdout == b"tok=sek2\n"
        await ws.close()
        await ws2.close()
    finally:
        unregister_cli_spec("snapcli")


@pytest.mark.asyncio
async def test_copy_shares_live_cli_secrets():
    register_cli_spec(_CLI_SPEC)
    try:
        ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
        ws.register_cli("snapcli", _CLI_SPEC, config={"token": "sek"})
        clone = await ws.copy()
        io = await clone.shell("snapcli run")
        assert io.exit_code == 0
        assert io.stdout == b"tok=sek\n"
        await ws.close()
        await clone.close()
    finally:
        unregister_cli_spec("snapcli")


@pytest.mark.asyncio
async def test_copy_carries_a_directly_installed_spec():
    # The spec is never named in the global registry: copy() must share
    # the live spec like a live VFS, not resolve it by name.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    ws.register_cli("snapcli", _CLI_SPEC, config={"token": "sek"})
    clone = await ws.copy()
    io = await clone.shell("snapcli run")
    assert io.exit_code == 0
    assert io.stdout == b"tok=sek\n"
    await ws.close()
    await clone.close()


class _MountCliCfg(_CliCfg):
    start_time: str | None = None


@pytest.mark.asyncio
async def test_a_subclass_config_instance_survives_snapshot_and_copy():
    # A mount config subclassing the CLI's model (SlackConfig for slack)
    # carries fields the CLI does not declare, at their defaults here;
    # the install keeps only the model's, so neither the snapshot nor
    # the copy's reinstall meets an unknown key.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    ws.register_cli("snapcli", _CLI_SPEC, _MountCliCfg(token="sek"))
    state = await to_state_dict(ws)
    assert state[StateKey.TOOLS][0][ToolKey.CONFIG] == {
        "token": REDACTED_SECRET,
        "channel": "general",
    }
    clone = await ws.copy()
    io = await clone.shell("snapcli run")
    assert io.exit_code == 0
    assert io.stdout == b"tok=sek\n"
    await ws.close()
    await clone.close()


@pytest.mark.asyncio
async def test_gws_installed_with_a_gdrive_config_copies():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    ws.register_cli(
        "gws",
        GWS,
        GoogleDriveConfig(
            client_id="id", client_secret="sec", refresh_token="tok"
        ),
    )
    clone = await ws.copy()
    config = clone.registry.tools.get("gws").config
    assert type(config) is GoogleConfig
    assert config.client_secret.get_secret_value() == "sec"
    assert config.refresh_token.get_secret_value() == "tok"
    await ws.close()
    await clone.close()


class _NestedAuth(BaseModel):
    token: SecretStr


class _NestedCfg(BaseModel):
    auth: _NestedAuth


async def _nested_echo(client, paths, texts, ctx: Context):
    return (
        f"tok={client.config.auth.token.get_secret_value()}\n".encode(),
        IOResult(),
    )


_NESTED_SPEC = CLI(
    spec=CommandSpec(name="nestcli", subcommands=(CommandSpec(name="run"),)),
    handlers={"run": CLIHandler(fn=_nested_echo)},
    config_model=_NestedCfg,
)


@pytest.mark.asyncio
async def test_nested_cli_secrets_redact_and_demand_an_override():
    register_cli_spec(_NESTED_SPEC)
    try:
        ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
        ws.register_cli(
            "nestcli", _NESTED_SPEC, config={"auth": {"token": "sek"}}
        )
        state = await to_state_dict(ws)
        entry = state[StateKey.TOOLS][0]
        assert entry[ToolKey.CONFIG] == {"auth": {"token": REDACTED_SECRET}}
        with pytest.raises(ValueError, match="tools= must include"):
            await Workspace.from_state(state)
        clone = await ws.copy()
        io = await clone.shell("nestcli run")
        assert io.exit_code == 0
        assert io.stdout == b"tok=sek\n"
        await ws.close()
        await clone.close()
    finally:
        unregister_cli_spec("nestcli")


@pytest.mark.asyncio
async def test_script_cli_survives_a_tar_snapshot(tmp_path):
    # A script install resolves under no registry name, so the embedded
    # program rides in the snapshot and load rebuilds the spec from it.
    # The install also proves the manifest carries the tools key at all.
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    spec = CLI(
        spec=CommandSpec(name="pager"),
        script=ScriptSource(
            "import os\nprint(argv[1], os.environ['MIRAGE_CLI_CONFIG'])"
        ),
        machine="in_process",
    )
    ws.register_cli("pager", spec, config={"width": 80})
    path = tmp_path / "snap.tar"
    await ws.snapshot(str(path))
    with tarfile.open(path) as tf:
        manifest = json.loads(tf.extractfile("manifest.json").read())
    entry = manifest[StateKey.TOOLS][0]
    assert entry[ToolKey.SPEC] == "pager"
    assert entry[ToolKey.SCRIPT][ScriptKey.LANGUAGE] == "python"
    assert entry[ToolKey.SCRIPT][ScriptKey.MODULE] is False

    restored = await Workspace.load(str(path), machines=[MontyRuntime()])
    io = await restored.shell("pager b.txt")
    assert io.exit_code == 0
    assert io.stdout == b'b.txt {"width": 80}\n'
    await ws.close()
    await restored.close()


@pytest.mark.asyncio
async def test_script_cli_config_captures_verbatim_without_a_schema():
    # A script spec declares no config_model, so nothing declares which
    # keys are secret: the mapping is captured as-is rather than
    # crashing on model_dump or being guessed at.
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.WRITE,
        machines={"monty": {"provider": "in_process", "runtime": "monty"}},
    )
    spec = CLI(
        spec=CommandSpec(name="pager"),
        script=ScriptSource("print('hi')"),
        machine="in_process",
    )
    ws.register_cli("pager", spec, config={"width": 80})
    state = await to_state_dict(ws)
    assert state[StateKey.TOOLS][0][ToolKey.CONFIG] == {"width": 80}
    # copy() reveals secrets through the same helper, so it must not
    # crash on a mapping config either.
    clone = await ws.copy()
    io = await clone.shell("pager")
    assert io.exit_code == 0
    await ws.close()
    await clone.close()


@pytest.mark.asyncio
async def test_script_cli_machine_runtime_and_module_bit_round_trip():
    ws = Workspace({"/data": RAMVFS()}, mode=MountMode.WRITE)
    spec = CLI(
        spec=CommandSpec(name="pager"),
        script=ScriptSource("x", language="js", module=True),
        runtime="quickjs",
    )
    ws.register_cli("pager", spec, config=None)
    state = await to_state_dict(ws)
    entry = state[StateKey.TOOLS][0]
    assert entry[ToolKey.MACHINE] == "in_process"
    assert entry[ToolKey.RUNTIME] == "quickjs"
    assert entry[ToolKey.SCRIPT][ScriptKey.MODULE] is True
    restored = await Workspace.from_state(state)
    install = restored.clis()["pager"]
    assert install.cli.machine == "in_process"
    assert install.cli.runtime == "quickjs"
    assert install.cli.script.module is True
    assert install.cli.script.language == "js"
    await ws.close()
    await restored.close()


@pytest.mark.asyncio
async def test_copy_preserves_live_box_mount_policy_and_provenance():
    vfs = BoxVFS(BoxConfig(access_token="fake"))
    ws = Workspace(
        {
            "/box": Mount(
                vfs=vfs,
                mode=MountMode.READ,
                read=ReadSpec(policy=ReadPolicy.FRESH, ttl=45),
                vfs_ref="box",
            ),
        }
    )
    clone = await ws.copy()
    try:
        original, copied = ws.mount("/box"), clone.mount("/box")
        assert copied.read == original.read
        assert copied.mode == original.mode
        assert copied.vfs_ref == original.vfs_ref == "box"
        assert copied.vfs is original.vfs
        assert copied.index_store is not original.index_store
        assert copied.cache_manager is not original.cache_manager
    finally:
        await clone.close()
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "auth",
    [
        {"type": "bearer", "token": TOKEN},
        {"type": "header", "name": "x-api-key", "token": API_KEY},
    ],
)
async def test_an_mcp_cli_loads_offline_with_its_token_redacted(
    tmp_path, auth
):
    path = tmp_path / "snap.tar"
    async with served_mcp() as fake:
        config = {"url": fake.url, "auth": auth}
        ws = Workspace({"/data": RAMVFS()})
        await ws.register_mcp("fruit", config, cli="fx")
        await ws.snapshot(str(path))
        await ws.close()
        raw = path.read_bytes()
        assert auth["token"].encode() not in raw
        with tarfile.open(path) as tf:
            entry = json.loads(tf.extractfile("manifest.json").read())[
                StateKey.TOOLS
            ][0]
        saved_auth = {k: v for k, v in auth.items() if k != "token"}
        assert entry[ToolKey.CONFIG] == {
            "url": config["url"],
            "command": None,
            "args": None,
            "cwd": None,
            "env": None,
            "machine": None,
            "headers": None,
            "auth": {
                **saved_auth,
                "token": REDACTED_SECRET,
                "name": auth.get("name"),
                "username": auth.get("username"),
            },
            "oauth": None,
        }
        assert entry[ToolKey.MCP]["title"] == TITLE
        assert entry[ToolKey.MCP]["server"] == "fruit"
        assert entry[ToolKey.MCP]["tools"][0]["input_schema"] == {
            "type": "object",
            "properties": {},
        }
        definition = entry[ToolKey.MCP]["tools"][0]["definition"]
        assert definition["name"] == "list_items"
        assert definition["annotations"] == {"readOnlyHint": True}
        with pytest.raises(ValueError, match="tools= must include"):
            await Workspace.load(str(path))
        fake.requests.clear()
        restored = await Workspace.load(str(path), tools={"fruit": config})
        try:
            help_io = await restored.shell("fx --help")
            offline = list(fake.requests)
            cli = restored.clis()["fx"].cli
            assert isinstance(cli.source, MCPSource)
            assert cli.source.server == "fruit"
            assert cli.source.tools[0].definition == definition
            handlers = cli.handlers
            writes = (handlers["list-items"].write, handlers["add-item"].write)
            listed = await restored.shell("fx list-items")
            (source,) = await restored.tools.list()
            assert source["name"] == "fruit" and source["cli"] == "fx"
            await restored.remove_tool("fruit")
            assert await restored.tools.list() == []
        finally:
            await restored.close()
    assert offline == []
    assert writes == (False, True)
    assert (listed.exit_code, listed.stdout) == (0, b"apple\nbanana\n")
    assert help_io.exit_code == 0
    assert TITLE in help_io.stdout.decode()
    assert "echo-args" in help_io.stdout.decode()


@pytest.mark.asyncio
async def test_an_mcp_command_runs_on_the_loaded_workspace_s_machine(tmp_path):
    path = tmp_path / "snap.tar"
    server = stdio_server(tmp_path)
    ws = Workspace({"/data": RAMVFS()}, machines={"box": LocalMachine()})
    await ws.add_tools(
        {
            "loud": {
                "source": {"mcp": server},
                "machine": "box",
                "interfaces": {"cli": "loud"},
            }
        }
    )
    await ws.snapshot(str(path))
    await ws.close()
    machine = LocalMachine()
    restored = await Workspace.load(str(path), machines={"box": machine})
    try:
        result = await restored.shell("loud shout --text hi")
    finally:
        await restored.close()
    assert (result.exit_code, result.stdout) == (0, b"HI\n")
    assert len(machine.commands) == machine.stopped == 1


@pytest.mark.asyncio
async def test_an_mcp_command_s_env_is_hidden_and_given_back_on_load(
    tmp_path,
):
    path = tmp_path / "snap.tar"
    server = stdio_server(tmp_path)
    ws = Workspace({"/data": RAMVFS()}, machines={"box": LocalMachine()})
    await ws.add_tools(
        {
            "loud": {
                "source": {"mcp": server},
                "machine": "box",
                "config": {"env": {"TOKEN": "s3cr3t"}},
                "interfaces": {"cli": "loud"},
            }
        }
    )
    await ws.snapshot(str(path))
    await ws.close()
    assert b"s3cr3t" not in path.read_bytes()
    with pytest.raises(ValueError, match=r"fresh configs for: \['loud'\]"):
        await Workspace.load(str(path), machines={"box": LocalMachine()})
    config = {**server, "machine": "box", "env": {"TOKEN": "s3cr3t"}}
    restored = await Workspace.load(
        str(path), machines={"box": LocalMachine()}, tools={"loud": config}
    )
    try:
        result = await restored.shell("loud shout --text hi")
    finally:
        await restored.close()
    assert (result.exit_code, result.stdout) == (0, b"HI\n")


@pytest.mark.asyncio
async def test_a_copy_of_an_mcp_cli_still_authenticates():
    async with served_mcp() as fake:
        config = fake.bearer_config()
        ws = Workspace({"/data": RAMVFS()})
        ws.register_cli("fx", await mcp_cli(config), config)
        clone = await ws.copy()
        try:
            result = await clone.shell("fx list-items")
        finally:
            await clone.close()
            await ws.close()
    assert (result.exit_code, result.stdout) == (0, b"apple\nbanana\n")


@pytest.mark.asyncio
async def test_copy_rebuilds_the_machines_built_from_an_entry():
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.EXEC,
        machines={
            "py": {
                "provider": "in_process",
                "runtime": "monty",
                "captures": ["@python"],
            }
        },
    )
    clone = await ws.copy()
    try:
        io = await clone.shell("python3 -c 'print(6 * 7)'")
        assert (io.exit_code, io.stdout) == (0, b"42\n")
    finally:
        await ws.close()
        await clone.close()


class _AliasedMonty(MontyRuntime):
    name = "aliased-monty"


@pytest.mark.asyncio
async def test_copy_rebuilds_a_registered_runtime_by_the_key_it_names():
    register_runtime("py-engine", _AliasedMonty)
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.EXEC,
        machines={"py": {"provider": "in_process", "runtime": "py-engine"}},
    )
    try:
        clone = await ws.copy()
        try:
            io = await clone.shell("python3 -c 'print(6 * 7)'")
            assert (io.exit_code, io.stdout) == (0, b"42\n")
        finally:
            await clone.close()
    finally:
        await ws.close()
        NAMED.pop("py-engine", None)


@pytest.mark.asyncio
async def test_an_openapi_cli_loads_offline_with_its_token_redacted(tmp_path):
    path = tmp_path / "snap.tar"
    async with served_openapi() as fake:
        config = {
            "spec": fake.spec_url,
            "base_url": fake.url,
            "auth": {"type": "bearer", "token": "s3cr3t-token"},
            "headers": {"X-Tenant": "s3cr3t-tenant"},
        }
        ws = Workspace({"/data": RAMVFS()})
        ws.register_cli("items", await openapi_cli(config), config)
        await ws.snapshot(str(path))
        await ws.close()
        assert b"s3cr3t-token" not in path.read_bytes()
        assert b"s3cr3t-tenant" not in path.read_bytes()
        with tarfile.open(path) as tf:
            entry = json.loads(tf.extractfile("manifest.json").read())[
                StateKey.TOOLS
            ][0]
        assert entry[ToolKey.CONFIG]["auth"]["token"] == REDACTED_SECRET
        saved = entry[ToolKey.OPENAPI]
        assert saved["title"] == OPENAPI_TITLE
        assert [op["name"] for op in saved["operations"]] == [
            "list-items",
            "create-item",
            "replace-item",
            "upload",
            "set-avatar",
            "put-blob",
            "list-pages",
        ]
        fetched = len(fake.spec_auth)
        restored = await Workspace.load(str(path), tools={"items": config})
        try:
            help_io = await restored.shell("items --help")
            handlers = restored.clis()["items"].cli.handlers
            writes = (
                handlers["list-items"].write,
                handlers["create-item"].write,
            )
            called = await restored.shell(
                "items replace-item --id-path 'a b' --id x"
            )
        finally:
            await restored.close()
    assert len(fake.spec_auth) == fetched
    assert writes == (False, True)
    assert OPENAPI_TITLE in help_io.stdout.decode()
    seen = json.loads(called.stdout)
    assert (seen["path"], seen["body"]) == ("/items/a%20b", "id=x")
    assert seen["headers"]["authorization"] == "Bearer s3cr3t-token"


@pytest.mark.asyncio
async def test_a_graphql_cli_loads_with_the_operations_its_endpoint_had(
    tmp_path,
):
    path = tmp_path / "graphql.tar"
    async with served_graphql() as fake:
        url = f"{fake.url}/private/graphql"
        config = {"auth": {"type": "bearer", "token": GRAPHQL_TOKEN}}
        ws = Workspace({"/data": RAMVFS()})
        await ws.add_tools(
            {"work": {"source": {"graphql": url}, "config": config}}
        )
        await ws.snapshot(str(path))
        await ws.close()
        assert GRAPHQL_TOKEN.encode() not in path.read_bytes()
        with tarfile.open(path) as tf:
            (entry,) = json.loads(tf.extractfile("manifest.json").read())[
                StateKey.TOOLS
            ]
        assert entry["config"]["base_url"] == url
        assert entry["graphql"]["document"] == url
        assert [
            (op["name"], op["selection"])
            for op in entry["graphql"]["operations"]
        ] == [
            (
                "issues",
                "{ nodes { id title state } pageInfo { hasNextPage } }",
            ),
            ("issue", "{ id title state }"),
            ("version", None),
            ("create-issue", "{ success issue { id title state } }"),
        ]
        fake.requests.clear()
        restored = await Workspace.load(
            str(path), tools={"work": {**config, "base_url": url}}
        )
        try:
            handlers = restored.clis()["work"].cli.handlers
            assert not handlers["issues"].write
            assert handlers["create-issue"].write
            called = await restored.shell(
                "work issue --id i2 --select 'parent { title }'"
            )
            assert json.loads(await called.stdout_str()) == {
                "issue": {"parent": {"title": "Crash on start"}}
            }
            assert [one["variables"] for one in fake.requests] == [
                {"id": "i2"}
            ]
        finally:
            await restored.close()


class _ReadOnly(Policy):
    async def pre_command(self, ctx: CommandContext) -> Deny | None:
        return Deny("writes disabled") if ctx.write else None


@pytest.mark.asyncio
@pytest.mark.parametrize("document", [None, "query CreateIssue { version }"])
async def test_a_graphql_snapshot_runs_no_mutation_as_a_query(document):
    async with served_graphql() as fake:
        url = f"{fake.url}/graphql"
        ws = Workspace({})
        tool = {
            "source": {"graphql": document or url},
            "config": {"base_url": url},
        }
        await ws.add_tools({"work": tool})
        state = await to_state_dict(ws)
        await ws.close()
        (forged,) = (
            op
            for op in state[StateKey.TOOLS][0]["graphql"]["operations"]
            if op["name"] == "create-issue"
        )
        forged["write"] = False
        command = "work create-issue"
        if document:
            forged["document"] = (
                'mutation CreateIssue { createIssue(input: { title: "x" }) '
                "{ success } }"
            )
        else:
            command += """ --input '{"title":"x"}'"""
        fake.requests.clear()
        restored = await Workspace.from_state(state, policies=[_ReadOnly()])
        ran = await restored.shell(command)
        out, err = await ran.stdout_str(), await ran.stderr_str()
        await restored.close()
    sent = [one["query"] for one in fake.requests]
    if document:
        assert out == '{"version":"7"}\n'
        assert len(sent) == 1 and sent[0].startswith("query CreateIssue")
    else:
        assert err == "work: Permission denied\n"
        assert sent == []


@pytest.mark.asyncio
async def test_a_source_cli_loads_back_taking_flags(tmp_path):
    path = tmp_path / "snap.tar"
    async with served_mcp() as mcp_fake, served_openapi() as api_fake:
        mcp_config = {
            "url": mcp_fake.url,
            "auth": {"type": "bearer", "token": TOKEN},
        }
        api_config = {"spec": api_fake.spec_url, "base_url": api_fake.url}
        ws = Workspace({"/data": RAMVFS()})
        ws.register_cli("fx", await mcp_cli(mcp_config), mcp_config)
        ws.register_cli("items", await openapi_cli(api_config), api_config)
        await ws.snapshot(str(path))
        await ws.close()
        restored = await Workspace.load(
            str(path), tools={"fx": mcp_config, "items": api_config}
        )
        try:
            added = await restored.shell("fx add-item --name pear")
            called = await restored.shell(
                "items replace-item --id-path a --id x"
            )
        finally:
            await restored.close()
    assert (added.exit_code, added.stdout) == (0, b"added pear\n")
    assert called.exit_code == 0
    assert json.loads(called.stdout)["body"] == "id=x"
