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

# ruff: noqa: E402

import sys
from pathlib import Path

sys.path[:] = [
    p for p in sys.path if p not in (str(Path(__file__).parent), "")
]

import asyncio
import json
import subprocess
from tempfile import TemporaryDirectory

from agents.sandbox import Manifest
from agents.sandbox.snapshot import LocalSnapshotSpec

from mirage import Mount, MountMode, Workspace, build_vfs, register_vfs
from mirage.agents.openai_agents import MirageSandboxClient
from mirage.cache.index import IndexConfig
from mirage.vfs.ram import RAMVFS
from mirage.workspace.mount.errors import WritePolicyError
from mirage.workspace.snapshot.manifest import split_manifest_and_blobs
from mirage.workspace.snapshot.tar_io import read_tar, write_tar


class PortableRAM(RAMVFS):
    pass


async def check(ws: Workspace, command: str, stdout: str = "") -> None:
    result = await ws.shell(command)
    assert result.exit_code == 0, (command, await result.stderr_str())
    assert await result.stderr_str() == "", command
    assert await result.stdout_str() == stdout, command


async def functions(ws: Workspace, phase: str) -> None:
    """Run the shared portable-function case across a process boundary."""
    corpus = json.loads(
        (Path(__file__).parent / "lifecycle/cases.json").read_text()
    )
    case = next(
        c
        for c in corpus["cases"]
        if c["id"] == "function_sources_survive_snapshot_restore"
    )
    steps = case["steps"]
    boundary = "snapshot" if phase == "write" else "checkout"
    at = next(i for i, step in enumerate(steps) if step["op"] == boundary)
    selected = steps[:at] if phase == "write" else steps[at + 1 :]
    for step in selected:
        command = step["command"].replace("/data/", "/direct/")
        result = await ws.shell(command)
        expected = step["expect"]["value"]
        assert {
            "exit_code": result.exit_code,
            "stdout": await result.stdout_str(),
            "stderr": await result.stderr_str(),
        } == expected, command


async def write(path: Path) -> None:
    ws = Workspace(
        {
            "/direct/": RAMVFS(),
            "/nested/registered/": Mount(
                build_vfs("portable-ram"),
                vfs_ref="portable-ram",
                index=IndexConfig(ttl=37),
            ),
        },
        mode=MountMode.WRITE,
    )
    try:
        await check(ws, "printf 'portable\\n' > /direct/note.txt")
        await check(ws, "printf 'registered\\n' > /nested/registered/note.txt")
        await check(ws, "ln -s /direct/note.txt /nested/registered/link")
        await functions(ws, "write")
        await ws.snapshot(path)
    finally:
        await ws.close()


async def saved_settings(path: Path) -> None:
    """Both loaders see the same hand-edited RAM size and malformed policy."""
    manifest, blobs = split_manifest_and_blobs(read_tar(path))
    direct = next(m for m in manifest["mounts"] if m["prefix"] == "/direct/")
    direct["vfs_state"]["config"] = {"capacity": "1K"}
    sized = path.with_name("sized.tar")
    write_tar(sized, manifest, blobs)
    ws = await Workspace.load(sized)
    try:
        mount = next(m for m in ws.mounts() if m.prefix == "/direct/")
        assert (await mount.vfs.capacity()).total == 1024
    finally:
        await ws.close()

    manifest["write"] = ["unconditional"]
    invalid = path.with_name("invalid.tar")
    write_tar(invalid, manifest, blobs)
    try:
        ws = await Workspace.load(invalid)
    except WritePolicyError as error:
        assert "unknown write policy" in str(error)
    else:
        await ws.close()
        raise AssertionError("accepted a write policy array")


async def read(path: Path) -> None:
    ws = await Workspace.load(path)
    try:
        await check(ws, "cat /direct/note.txt", "portable\n")
        await check(ws, "cat /nested/registered/*.txt", "registered\n")
        await check(ws, "cat /nested/registered/link", "portable\n")
        await functions(ws, "read")
        registered = next(
            m for m in ws.mounts() if m.prefix == "/nested/registered/"
        )
        assert isinstance(registered.vfs, PortableRAM)
        assert registered.index_config == IndexConfig(ttl=37)
    finally:
        await ws.close()


async def agent_archive(path: Path, command: list[str], cwd: Path) -> None:
    ws = Workspace(
        {p: RAMVFS() for p in ("/", "/workspace", "/data")},
        mode=MountMode.WRITE,
    )
    try:
        client = MirageSandboxClient(ws)
        session = await client.create(
            manifest=Manifest(root="/workspace"),
            snapshot=LocalSnapshotSpec(base_path=path.parent),
        )
        await session.start()
        await check(ws, "echo task > /workspace/task")
        await check(ws, "echo python > /data/value")
        await session.stop()
        assert not any(
            "workspace-fingerprint" in event.get("command", "")
            for event in await ws.observer.events()
        )
        snapshot = session.state.snapshot
        with await snapshot.restore() as archive:
            path.write_bytes(archive.read())
        await client.delete(session)
        subprocess.run(
            [*command, "agent", str(path)], cwd=cwd, check=True, timeout=60
        )
        with path.open("rb") as archive:
            await snapshot.persist(archive)
        resumed = await client.resume(session.state)
        await resumed.start()
        await check(
            ws, "cat /workspace/task /data/value", "task\ntypescript\n"
        )
    finally:
        await ws.close()


async def main() -> None:
    register_vfs("portable-ram", PortableRAM)
    here = Path(__file__).resolve().parent
    command = [
        "pnpm",
        "--filter",
        "@struktoai/mirage-integ",
        "exec",
        "tsx",
        "snapshot_smoke.ts",
    ]
    with TemporaryDirectory(prefix="mirage-snapshot-smoke-") as folder:
        path = Path(folder) / "state.tar"
        await write(path)
        await saved_settings(path)
        subprocess.run(
            [*command, "read", str(path)],
            cwd=here.parent / "typescript",
            check=True,
            timeout=60,
        )
        subprocess.run(
            [*command, "write", str(path)],
            cwd=here.parent / "typescript",
            check=True,
            timeout=60,
        )
        await read(path)
        await agent_archive(path, command, here.parent / "typescript")
    print(
        "Snapshot smoke passed in both directions: "
        "direct/registered mounts, portable functions and OpenAI agent archives"
    )


if __name__ == "__main__":
    asyncio.run(main())
