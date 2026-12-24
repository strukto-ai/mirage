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
from typing import Any

import pytest

from mirage.io.types import ByteSource
from mirage.types import Limit, MountMode, OnExceed, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.session.session import SessionState


def _build_ws(n_lines: int) -> Workspace:
    r = RAMVFS()
    r._store.dirs.add("/")
    body = b"".join(f"line{i}\n".encode() for i in range(n_lines))
    r._store.files["/big.txt"] = body
    return Workspace({"/": (r, MountMode.WRITE)})


def _override(ws: Workspace, name: str, limit: Limit) -> None:
    mounts = list(ws._registry._mounts)
    for m in mounts:
        m.command_limits[name] = limit


async def _run(ws: Workspace, cmd: str):
    try:
        io = await ws.shell(cmd)
        stdout = await io.stdout_str()
        stderr = await io.stderr_str()
        return io.exit_code, stdout, stderr
    finally:
        await ws.close()


def test_cat_truncates_at_default_2000():
    ws = _build_ws(2500)
    code, out, err = asyncio.run(_run(ws, "cat /big.txt"))
    assert code == 0
    assert out.count("\n") == 2000
    assert out.startswith("line0\n")
    assert "line1999\n" in out
    assert "line2000" not in out
    assert "truncated" in err


def test_pipe_intermediate_not_capped():
    ws = _build_ws(2500)
    code, out, _ = asyncio.run(_run(ws, "cat /big.txt | wc -l"))
    assert code == 0
    assert out.strip() == "2500"


def test_pipe_terminal_under_limit_no_notice():
    ws = _build_ws(2500)
    code, out, err = asyncio.run(_run(ws, "cat /big.txt | tail -n 3"))
    assert code == 0
    assert out == "line2497\nline2498\nline2499\n"
    assert "truncated" not in err


def test_mount_override_caps_small():
    ws = _build_ws(5)
    _override(ws, "cat", Limit(max_lines=3))
    code, out, err = asyncio.run(_run(ws, "cat /big.txt"))
    assert code == 0
    assert out == "line0\nline1\nline2\n"
    assert "truncated" in err


def test_on_exceed_error_mode():
    ws = _build_ws(5)
    _override(ws, "cat", Limit(max_lines=3, on_exceed=OnExceed.ERROR))
    code, out, err = asyncio.run(_run(ws, "cat /big.txt"))
    assert code == 1
    assert out == ""
    assert "truncated" in err


def test_below_limit_untouched():
    ws = _build_ws(5)
    code, out, err = asyncio.run(_run(ws, "cat /big.txt"))
    assert code == 0
    assert out == "line0\nline1\nline2\nline3\nline4\n"
    assert "truncated" not in err


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command,expected,truncated",
    [
        ("seq 1 5; echo end | head -1", "1\n2\n3\n4\n5\nend\n", False),
        ("cat /data/n; echo end", "1\n2\nend\n", True),
        ("cat /data/n | wc -l", "5\n", False),
        ("cat /data/n | head -n 4", "1\n2\n3\n", True),
        ("head -n 3 /data/n", "1\n2\n3\n", False),
        ("{ cat /data/n; echo end; }", "1\n2\nend\n", True),
        ("f(){ cat /data/n; echo end; }; f", "1\n2\nend\n", True),
        ("{ cat /data/n; echo end; } | wc -l", "6\n", False),
        ("cat /data/n > /data/out; wc -l < /data/out", "5\n", False),
        (
            "{ cat /data/n; echo end; } > /data/out; wc -l < /data/out",
            "6\n",
            False,
        ),
        ("( cat /data/n; echo end )", "1\n2\nend\n", True),
        ("cat /data/n | { head -n 4; echo end; }", "1\n2\n3\nend\n", True),
        ("grep absent /data/n || echo missing", "missing\n", False),
    ],
)
async def test_command_output_boundaries(command, expected, truncated):
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.EXEC,
        command_limits={
            "cat": Limit(max_lines=2),
            "head": Limit(max_lines=3),
            "grep": Limit(max_lines=2),
        },
    )
    try:
        await ws.shell("seq 1 5 > /data/n")
        result = await ws.shell(command)
        assert await result.stdout_str() == expected
        assert ("truncated" in await result.stderr_str()) is truncated
        assert result.exit_code == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "command,expected,code",
    [
        ("cat /data/n && echo success", "", 1),
        ("cat /data/n || echo recovery", "recovery\n", 0),
        ("cat /data/n; echo $?", "1\n", 0),
        ("seq 1 5 | cat; echo ${PIPESTATUS[@]}", "0 1\n", 0),
    ],
)
async def test_error_limit_precedes_control_flow(command, expected, code):
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.EXEC,
        command_limits={"cat": Limit(max_lines=2, on_exceed=OnExceed.ERROR)},
    )
    try:
        await ws.shell("seq 1 5 > /data/n")
        result = await ws.shell(command)
        assert await result.stdout_str() == expected
        assert result.exit_code == code
        assert "cat: output truncated" in await result.stderr_str()
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line, code",
    [
        ("rg 1 /a/n", 0),
        ("rg -v zzz /a/n", 0),
        ("rg --json 1 /a/n", 0),
        ("rg 1 /a", 0),
        ("rg -j1 1 /a", 0),
        ("rg -j1 1 /a/n /a/nosuch", 0),
        ("rg -j1 1 /a/nosuch /a/n", 2),
        ("rg --passthru zzz /a/n", 1),
        ("rg 1 /a/n /b/n", 0),
        ("rg 1 /a /b", 0),
        ("rg 1 /a/n && true", 0),
        ("seq 200000 | rg 1", 0),
        ("echo /a/n | xargs rg 1", 0),
        ("find /a/n -exec rg 1 {} +", 0),
        ("grep 1 /a/n", 0),
        ("grep 1 /a/n /b/n", 0),
    ],
)
async def test_a_search_cut_at_its_limit_says_so_and_keeps_its_status(
    line, code
):
    # Mirage's limit is no reader that left: what the search selected
    # decides its status, and the notice outlives the search's own stderr.
    limits = {"rg": Limit(max_lines=2), "grep": Limit(max_lines=2)}
    ws = Workspace(
        {"/a": RAMVFS(), "/b": RAMVFS()},
        mode=MountMode.WRITE,
        command_limits=limits,
    )
    try:
        await ws.shell("seq 200000 | tee /a/n > /b/n")
        result = await ws.shell(line)
        assert (await result.stdout_str()).count("\n") == 2
        assert (await result.stderr_str()).count("output truncated") == 1
        assert result.exit_code == code
    finally:
        await ws.close()


class _LostVFS(RAMVFS):
    """A store whose reads fail."""

    async def read(self, *args: Any, **kwargs: Any) -> ByteSource:
        raise RuntimeError("store unreachable")


@pytest.mark.asyncio
@pytest.mark.parametrize("name", ["rg", "rg -j1", "grep"])
async def test_a_cut_search_still_reports_a_store_that_failed(name):
    limits = {"rg": Limit(max_lines=2), "grep": Limit(max_lines=2)}
    ws = Workspace(
        {"/far": _LostVFS(), "/ok": RAMVFS()},
        mode=MountMode.WRITE,
        command_limits=limits,
    )
    try:
        await ws.shell("echo 1 > /far/a; seq 200000 > /ok/n")
        result = await ws.shell(f"{name} 1 /far/a /ok/n")
        assert (await result.stdout_str()).count("\n") == 2
        assert "store unreachable" in await result.stderr_str()
        assert result.exit_code == 2
    finally:
        await ws.close()


class _PartlyLostVFS(RAMVFS):
    """A store that fails to read the files named ``lost``."""

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> ByteSource:
        if path.virtual.endswith("/lost"):
            raise RuntimeError("store unreachable")
        return await super().read(path, offset, size)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "line",
    ["rg 1 /a", "rg -j1 1 /a", "rg 1 /a/f /a/lost", "grep -r 1 /a"],
)
async def test_a_cut_search_leaves_out_a_failure_past_its_cut(line):
    # The caller already has all it takes: nothing past the cut failed it.
    limits = {"rg": Limit(max_lines=2), "grep": Limit(max_lines=2)}
    ws = Workspace(
        {"/a": _PartlyLostVFS()}, mode=MountMode.WRITE, command_limits=limits
    )
    try:
        await ws.shell("seq 11 19 > /a/f; echo 1 > /a/lost")
        result = await ws.shell(line)
        name = line.split()[0]
        assert (await result.stdout_str()).count("\n") == 2
        assert (await result.stderr_str()).startswith(f"{name}: output trunc")
        assert result.exit_code == 0
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_profile_limits_are_session_owned_and_survive_storage():
    ws = Workspace(
        {"/data": (RAMVFS(), MountMode.EXEC, {"head": Limit(max_lines=1)})},
        command_limits={"head": Limit(max_lines=3)},
        profiles={
            "small": {"command_limits": {"head": {"max_lines": 2}}},
            "large": {"command_limits": {"head": {"max_lines": None}}},
        },
    )
    try:
        await ws.shell("seq 1 5 > /data/n")
        small = ws.create_session("small", profile="small")
        ws.create_session("large", profile="large")
        for session_id, count in [(None, 3), ("small", 2), ("large", 4)]:
            result = await ws.shell(
                "cat /data/n | head -n 4", session_id=session_id
            )
            assert len((await result.stdout_str()).splitlines()) == count
        result = await ws.shell("head -n 4 /data/n", session_id="large")
        assert len((await result.stdout_str()).splitlines()) == 4
        restored = SessionState.from_dict(small.to_dict())
        assert restored.command_limits["head"].max_lines == 2
        assert restored.fork().command_limits["head"].max_lines == 2
        assert "terminal_output" not in small.to_dict()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_profile_can_raise_the_line_deadline():
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.EXEC,
        command_limits={"@line": Limit(timeout_seconds=0.05)},
        profiles={
            "relaxed": {"command_limits": {"@line": {"timeout_seconds": 5}}}
        },
    )
    try:
        ws.create_session("relaxed", profile="relaxed")
        assert (await ws.shell("sleep .2")).exit_code == 124
        assert (
            await ws.shell("sleep .2", session_id="relaxed")
        ).exit_code == 0
    finally:
        await ws.close()


@pytest.mark.parametrize(
    "mount_limits,options",
    [
        ({}, {"command_limits": {"sleep": Limit(timeout_seconds=1)}}),
        ({"@line": Limit(timeout_seconds=1)}, {}),
        (
            {},
            {
                "profiles": {
                    "p": {"command_limits": {"@line": {"max_lines": 1}}}
                }
            },
        ),
    ],
    ids=["workspace", "mount", "profile"],
)
def test_a_time_limit_where_none_applies_is_refused(mount_limits, options):
    with pytest.raises(ValueError, match="command_limits"):
        Workspace(
            {"/data": (RAMVFS(), MountMode.READ, mount_limits)}, **options
        )


@pytest.mark.asyncio
async def test_copy_keeps_workspace_command_limits():
    ws = Workspace(
        {"/data": RAMVFS()},
        mode=MountMode.WRITE,
        command_limits={"cat": Limit(max_lines=2)},
    )
    copy = await ws.copy()
    try:
        await copy.shell("seq 1 5 > /data/n")
        result = await copy.shell("cat /data/n")
        assert await result.stdout_str() == "1\n2\n"
    finally:
        await copy.close()
        await ws.close()
