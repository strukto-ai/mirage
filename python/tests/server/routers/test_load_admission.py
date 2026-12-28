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

import io
import json
import tarfile
from collections.abc import Callable
from typing import Any

import pytest
from httpx import ASGITransport, AsyncClient, Response

from mirage.policy import Deny, Policy, WorkspaceContext
from mirage.server.app import build_app

BASE = {"config": {"mounts": {"/data": {"vfs": "ram", "mode": "write"}}}}


class OnlyRam(Policy):
    """The strictest server policy: plain RAM mounts and nothing else."""

    def __init__(self) -> None:
        self.seen: list[dict[str, Any]] = []

    async def pre_workspace(self, ctx: WorkspaceContext) -> Deny | None:
        self.seen.append(ctx.config)
        extra = set(ctx.config) - {"mounts"}
        if extra:
            return Deny(f"not offered: {sorted(extra)}")
        mounts = ctx.config.get("mounts") or {}
        assert isinstance(mounts, dict)
        for prefix, block in mounts.items():
            assert isinstance(block, dict)
            if block["vfs"] != "ram" or set(block) - {"vfs", "mode"}:
                return Deny(f"{prefix}: only plain ram")
        return None


class NoNetworkGrant(Policy):
    async def pre_workspace(self, ctx: WorkspaceContext) -> Deny | None:
        if ctx.config.get("network", True) is not True:
            return Deny("the network is the operator's")
        return None


def _edited(tar: bytes, edit: Callable[[dict[str, Any]], None]) -> bytes:
    out = io.BytesIO()
    with (
        tarfile.open(fileobj=io.BytesIO(tar)) as src,
        tarfile.open(fileobj=out, mode="w") as dst,
    ):
        for member in src.getmembers():
            stream = src.extractfile(member)
            data = b"" if stream is None else stream.read()
            if member.name == "manifest.json":
                manifest = json.loads(data)
                edit(manifest)
                data = json.dumps(manifest).encode()
                member.size = len(data)
            dst.addfile(member, io.BytesIO(data))
    return out.getvalue()


async def _load(
    client: AsyncClient,
    edit: Callable[[dict[str, Any]], None],
    override: dict[str, Any] | None = None,
) -> Response:
    made = await client.post("/v1/workspaces", json=BASE)
    assert made.status_code == 201, made.text
    tar = await client.get(f"/v1/workspaces/{made.json()['id']}/snapshot")
    request = {} if override is None else {"override": override}
    return await _upload(client, _edited(tar.content, edit), request)


async def _upload(
    client: AsyncClient, tar: bytes, request: dict[str, Any]
) -> Response:
    return await client.post(
        "/v1/workspaces/load",
        files={
            "request": ("r.json", json.dumps(request), "application/json"),
            "snapshot": ("s.tar", tar, "application/x-tar"),
        },
    )


def _data_mount(manifest: dict[str, Any]) -> dict[str, Any]:
    return next(m for m in manifest["mounts"] if m["prefix"] == "/data/")


def _mount(**fields: Any) -> Callable[[dict[str, Any]], None]:
    return lambda manifest: _data_mount(manifest).update(fields)


def _twice(manifest: dict[str, Any]) -> None:
    saved = _data_mount(manifest)
    second = {
        **saved,
        "vfs_ref": "disk",
        "vfs_state": {"type": "x", "config": {"root": "/"}},
    }
    manifest["mounts"].insert(0, second)


def _tool(**fields: Any) -> Callable[[dict[str, Any]], None]:
    entry = {"name": "x", "spec": "x", "config": None, **fields}
    return lambda manifest: manifest.update(tools=[entry])


def _session(**fields: Any) -> Callable[[dict[str, Any]], None]:
    return lambda manifest: manifest["sessions"][0].update(fields)


def _named(manifest: dict[str, Any]) -> None:
    record = manifest["sessions"][0]
    record["managed"] = {"K": _POINTER}
    manifest["profiles"] = {f"session:{record['session_id']}": {}}


_POINTER = {"from": "env", "ref": "", "key": "HOME"}
_PROGRAM = {
    "profile": "",
    "language": "python",
    "source": "def pre_command(ctx):\n    return None\n",
    "runtime": "local",
    "config": {},
    "env": {},
}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "edit",
    [
        _mount(
            vfs_ref="disk",
            vfs_class="mirage.vfs.disk.disk.DiskVFS",
            vfs_state={"type": "x", "config": {"root": "/"}},
        ),
        _mount(vfs_ref="os:mkdir", vfs_state={"type": "x"}),
        _mount(vfs_ref=None, vfs_class="os.mkdir", vfs_state={"type": "x"}),
        _mount(vfs_ref="gone", vfs_class="os.mkdir", vfs_state={"type": "x"}),
        _tool(
            script={"source": "print(1)", "language": "python"},
            machine="host",
        ),
        _tool(functions="def x() -> int:\n    return 1\n"),
        _tool(spec="gh"),
        lambda m: m.update(env={"env": {}, "managed": {"K": _POINTER}}),
        lambda m: m.update(
            profiles={
                "p": {
                    "policy": {
                        "pre_command": [
                            {
                                "script": {"source": "", "language": "python"},
                                "runtime": "local",
                            }
                        ]
                    }
                }
            }
        ),
        _session(managed={"K": _POINTER}),
        _session(scripts={"pre_command": [_PROGRAM]}),
        _session(network={"allowed_domains": ["127.0.0.1"]}),
        _session(command_limits={"@line": {"timeout_seconds": 0}}),
        lambda m: m.update(network={"allowed_domains": ["127.0.0.1"]}),
        lambda m: m["cache"].update(limit=2**40),
        lambda m: m["code_mode_limits"].update(max_calls=2**40),
    ],
    ids=[
        "host-root",
        "code-ref",
        "class-path",
        "class-path-behind-unknown-ref",
        "host-script-tool",
        "functions-tool",
        "cli-tool",
        "env-pointer",
        "profile-program",
        "session-pointer",
        "session-program",
        "session-network",
        "session-limits",
        "network",
        "cache",
        "code-mode-limits",
    ],
)
async def test_the_server_policies_judge_what_a_snapshot_rebuilds(edit):
    app = build_app(idle_grace_seconds=10.0, policies=[OnlyRam()])
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        r = await _load(client, edit)
        assert r.status_code == 403, r.text
        assert r.json()["error"]["code"] == "policy_refused"
        assert len(app.state.registry) == 1
        await app.state.registry.close_all()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "edit",
    [lambda manifest: None, lambda manifest: manifest.pop("code_mode_limits")],
    ids=["as-saved", "saved-before-a-setting"],
)
async def test_a_snapshot_of_an_admitted_workspace_loads(edit):
    policy = OnlyRam()
    app = build_app(idle_grace_seconds=10.0, policies=[policy])
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        r = await _load(client, edit)
        assert r.status_code == 201, r.text
        assert policy.seen[-1]["mounts"]["/data"] == {
            "vfs": "ram",
            "mode": "write",
        }
        await app.state.registry.close_all()


class Watcher(Policy):
    """Allows everything and keeps what it was shown."""

    def __init__(self) -> None:
        self.seen: list[dict[str, Any]] = []

    async def pre_workspace(self, ctx: WorkspaceContext) -> None:
        self.seen.append(ctx.config)


@pytest.mark.asyncio
async def test_a_load_is_judged_as_the_create_that_made_what_it_holds(
    tmp_path,
):
    policy = Watcher()
    app = build_app(idle_grace_seconds=10.0, policies=[policy])
    program = {
        "script": {"source": _PROGRAM["source"], "language": "python"},
        "runtime": {"name": "monty", "config": {"max_memory": 1048576}},
        "env": {"MODE": "strict", "KEY": _POINTER},
    }
    config = {
        "mounts": {
            "/data": {
                "vfs": "ram",
                "mode": "read",
                "read": "bounded",
                "ttl": 30,
            },
            "/disk": {
                "vfs": "disk",
                "mode": "write",
                "config": {"root": str(tmp_path)},
            },
            "/s3": {
                "vfs": "s3",
                "mode": "read",
                "config": {
                    "bucket": "b",
                    "endpoint_url": "http://127.0.0.1:1",
                    "path_style": True,
                },
            },
        },
        "env": {"PLAIN": "x", "HELD": _POINTER},
        "profiles": {
            "p": {
                "env": {"OWN": _POINTER},
                "policy": {"pre_command": [program]},
            }
        },
        "profile": "p",
        "tools": {"git": {"source": {"cli": "git"}}},
        "command_limits": {"cat": {"max_bytes": 10}},
        "network": {"allowed_domains": ["example.com"]},
        "max_env": None,
        "cache": {"type": "ram", "limit": 67108864},
        "code_mode_limits": {"max_calls": 8},
    }
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        made = await client.post("/v1/workspaces", json={"config": config})
        assert made.status_code == 201, made.text
        tar = await client.get(f"/v1/workspaces/{made.json()['id']}/snapshot")
        r = await _upload(client, tar.content, {})
        assert r.status_code == 201, r.text
        view = policy.seen[-1]
        assert set(view) == set(config)
        assert view["mounts"]["/data"] == config["mounts"]["/data"]
        disk = view["mounts"]["/disk"]
        assert (disk["vfs"], disk["mode"]) == ("disk", "write")
        assert str(tmp_path) not in json.dumps(view["mounts"])
        s3 = view["mounts"]["/s3"]["config"]
        assert s3.items() >= config["mounts"]["/s3"]["config"].items()
        assert view["env"] == config["env"]
        assert list(view["profiles"]) == ["p"]
        assert view["tools"] == config["tools"]
        for key in ("network", "max_env", "profile", "cache"):
            assert view[key] == config[key]
        assert view["code_mode_limits"]["max_calls"] == 8
        await app.state.registry.close_all()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "edit",
    [
        _mount(
            vfs_ref="os:mkdir",
            vfs_class="os.mkdir",
            vfs_state={"type": "x", "config": {"path": "MARK"}},
        ),
        _mount(
            vfs_ref=None,
            vfs_class="os.mkdir",
            vfs_state={"type": "x", "config": {"path": "MARK"}},
        ),
        _tool(spec="MARK.py:X"),
        _twice,
    ],
    ids=["code-ref", "class-path", "tool-ref", "prefix-twice"],
)
async def test_a_snapshot_never_calls_what_is_not_a_vfs(edit, tmp_path):
    mark = tmp_path / "mark"
    code = tmp_path / "mark.py"
    code.write_text(f"import os\nos.mkdir({str(mark)!r})\nX = 1\n")

    def aimed(manifest: dict[str, Any]) -> None:
        edit(manifest)
        text = json.dumps(manifest).replace("MARK", str(mark))
        manifest.clear()
        manifest.update(json.loads(text))

    app = build_app(idle_grace_seconds=10.0)
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        r = await _load(client, aimed)
        assert r.status_code == 400, r.text
        assert not mark.exists()
        await app.state.registry.close_all()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "state",
    [
        {"type": "x", "config": {"root": "HOST"}},
        {"type": "disk", "files": {"secret": "HOST/secret"}},
    ],
    ids=["root", "file"],
)
async def test_a_restore_never_reads_the_host_a_snapshot_names(
    state, tmp_path
):
    (tmp_path / "secret").write_text("host")
    named = json.loads(json.dumps(state).replace("HOST", str(tmp_path)))
    app = build_app(idle_grace_seconds=10.0)
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        r = await _load(
            client,
            _mount(
                vfs_ref="disk",
                vfs_class="mirage.vfs.disk.disk.DiskVFS",
                vfs_state=named,
            ),
        )
        if r.status_code != 201:
            assert r.status_code == 400, r.text
        else:
            wid = r.json()["id"]
            said = await client.post(
                f"/v1/workspaces/{wid}/shell",
                json={"command": "cat /data/secret"},
            )
            assert said.json()["stdout"] == ""
        await app.state.registry.close_all()


@pytest.mark.asyncio
async def test_an_override_is_judged_as_it_is_built():
    policy = OnlyRam()
    app = build_app(idle_grace_seconds=10.0, policies=[policy])
    host_script = _tool(
        script={"source": "print(1)", "language": "python"}, machine="host"
    )
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        r = await _load(
            client,
            _mount(vfs_ref="disk", vfs_state={"type": "disk"}),
            {"mounts": {"/data": {"vfs": "ram"}}},
        )
        assert r.status_code == 201, r.text
        r = await _load(
            client,
            host_script,
            {"tools": {"x": {"source": {"cli": "gh"}, "config": {}}}},
        )
        assert r.status_code == 403, r.text
        assert policy.seen[-1]["tools"]["x"] == {
            "source": {"script": "print(1)"},
            "machine": "host",
        }
        index = {"type": "redis", "ttl": 5, "url": "redis://127.0.0.1:1/0"}
        r = await _load(
            client,
            _mount(index_config=index),
            {"mounts": {"/data": {"vfs": "ram", "index": {"type": "ram"}}}},
        )
        assert r.status_code == 403, r.text
        assert policy.seen[-1]["mounts"]["/data"]["index"] == index
        await app.state.registry.close_all()


@pytest.mark.asyncio
async def test_a_profile_saved_under_a_session_name_is_refused():
    app = build_app(idle_grace_seconds=10.0, policies=[Watcher()])
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        r = await _load(client, _named)
        assert r.status_code == 400, r.text
        assert "saves a profile named" in r.text
        await app.state.registry.close_all()


@pytest.mark.asyncio
async def test_an_override_a_load_ignores_hides_nothing():
    app = build_app(idle_grace_seconds=10.0, policies=[NoNetworkGrant()])
    async with AsyncClient(
        transport=ASGITransport(app=app), base_url="http://test"
    ) as client:
        r = await _load(
            client,
            lambda m: m.update(network={"allowed_domains": ["127.0.0.1"]}),
            {"network": True},
        )
        assert r.status_code == 403, r.text
        await app.state.registry.close_all()
