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

import errno
import os
from unittest.mock import patch

import pytest
import pytest_asyncio

from mirage.types import MountMode, PathSpec
from mirage.vfs.redis import RedisVFS
from mirage.workspace import Workspace

REDIS_URL = os.environ.get("REDIS_URL", "")
pytestmark = pytest.mark.skipif(not REDIS_URL, reason="REDIS_URL not set")


@pytest_asyncio.fixture()
async def ws(redis_prefix):
    vfs = RedisVFS(url=REDIS_URL, key_prefix=redis_prefix)
    await vfs._store.clear()
    await vfs._store.add_dir("/")
    w = Workspace(
        {"/data": (vfs, MountMode.WRITE)},
        mode=MountMode.WRITE,
    )
    yield w
    await vfs._store.clear()
    await vfs._store.close()


async def _run(ws, cmd, stdin=None):
    io = await ws.shell(cmd, stdin=stdin)
    stdout = io.stdout
    if stdout is None:
        return ""
    if isinstance(stdout, bytes):
        return stdout.decode(errors="replace")
    chunks = [chunk async for chunk in stdout]
    return b"".join(chunks).decode(errors="replace")


@pytest.mark.asyncio
async def test_echo_and_cat(ws):
    await _run(ws, "echo hello > /data/hello.txt")
    result = await _run(ws, "cat /data/hello.txt")
    assert result == "hello\n"


@pytest.mark.asyncio
async def test_walk_checks_inferred_directories_but_reuses_file_rows(ws):
    vfs = ws.mount("/data").vfs
    store = vfs.accessor.store
    await store.set_file("/missing/note", b"x")
    await store.add_dir("/real")
    await store.set_file("/real/note", b"x")
    rows = await vfs.readdir(PathSpec.from_str_path("/"))
    assert [row.name for row in rows] == ["missing", "real"]
    with pytest.raises(FileNotFoundError):
        await vfs.stat(PathSpec.from_str_path("/missing"))

    with patch.object(store, "scan_paths", wraps=store.scan_paths) as scans:
        result = await ws.shell("find /data -maxdepth 1 -type d")
        scans.assert_called_once_with("/")
    assert result.exit_code == 0
    assert result.stdout == b"/data\n/data/real\n"
    with patch.object(store, "stat_at", wraps=store.stat_at) as stat:
        result = await ws.shell("find /data/real -maxdepth 1 -type f")
        assert result.exit_code == 0
        assert result.stdout == b"/data/real/note\n"
        assert all(args[0] != "/real/note" for args, _ in stat.call_args_list)


@pytest.mark.asyncio
async def test_walk_prefers_a_stored_directory_to_a_file_at_the_same_path(ws):
    vfs = ws.mount("/data").vfs
    store = vfs.accessor.store
    await store.set_file("/both", b"x")
    await store.add_dir("/both")
    root = PathSpec.from_str_path("/")
    directory = await vfs.stat(PathSpec.from_str_path("/both"))

    scan_paths = store.scan_paths

    async def directory_first(prefix):
        entries = [entry async for entry in scan_paths(prefix)]
        for entry in reversed(entries):
            yield entry

    with patch.object(store, "scan_paths", directory_first):
        assert await vfs.readdir(root) == [directory]
        assert await vfs.read_tree(root, limit=1) == {"both": directory}

    # A descendant implies a folder but cannot override a stored file.
    await store.set_file("/leaf", b"x")
    await store.set_file("/leaf/note", b"x")
    leaf = await vfs.stat(PathSpec.from_str_path("/leaf"))
    assert await vfs.readdir(root) == [directory, leaf]
    result = await ws.shell("find /data -maxdepth 1 -type d")
    assert result.exit_code == 0
    assert result.stdout == b"/data\n/data/both\n"


@pytest.mark.asyncio
async def test_walk_distinguishes_empty_files_from_keys_deleted_after_scan(ws):
    store = ws.mount("/data").vfs.accessor.store
    await store.set_file("/empty", b"")
    await store.set_file("/gone", b"x")
    stat_many = store.stat_many

    async def delete_after_scan(paths):
        await store.del_file("/gone")
        return await stat_many(paths)

    with patch.object(store, "stat_many", delete_after_scan):
        result = await ws.shell("rg --max-depth 1 --files /data")
    assert result.stdout == b"/data/empty\n"
    assert result.exit_code == 2
    assert b"/data/gone: No such file or directory" in result.stderr


@pytest.mark.asyncio
async def test_walk_checks_the_size_of_a_file_replaced_after_listing(ws):
    store = ws.mount("/data").vfs.accessor.store
    await store.set_file("/a", b"old")
    stat_many = store.stat_many

    async def replace_after_listing(paths):
        previous = await stat_many(paths)
        await store.set_file("/a", b"newer")
        return previous

    with patch.object(store, "stat_many", replace_after_listing):
        result = await ws.shell("find /data -maxdepth 1 -type f -size 5c")
    assert result.exit_code == 0
    assert result.stdout == b"/data/a\n"


@pytest.mark.asyncio
async def test_walk_retries_denied_file_checks_as_child_stats(ws):
    store = ws.mount("/data").vfs.accessor.store
    await store.set_file("/a", b"x")
    stat_many_at = store.stat_many_at

    async def checked(paths):
        if "/a" in paths:
            raise PermissionError(errno.EACCES, "Permission denied")
        return await stat_many_at(paths)

    with (
        patch.object(store, "stat_many_at", checked),
        patch.object(store, "stat_at", wraps=store.stat_at) as stat,
    ):
        result = await ws.shell("rg --max-depth 1 --files /data")
        stat.assert_any_await("/a")
    assert result.exit_code == 2
    assert result.stdout == b""
    assert b"/data/a: Permission denied" in result.stderr


@pytest.mark.asyncio
async def test_ls(ws):
    await _run(ws, "echo a > /data/a.txt")
    await _run(ws, "echo b > /data/b.txt")
    result = await _run(ws, "ls /data/")
    assert "a.txt" in result
    assert "b.txt" in result


@pytest.mark.asyncio
async def test_stat(ws):
    await _run(ws, "echo hello > /data/f.txt")
    result = await _run(ws, "stat /data/f.txt")
    assert "File: /data/f.txt" in result
    assert "Size: 6 " in result


@pytest.mark.asyncio
async def test_head(ws):
    await _run(ws, "echo 'line1\nline2\nline3' > /data/f.txt")
    result = await _run(ws, "head -n 2 /data/f.txt")
    assert "line1" in result
    assert "line2" in result


@pytest.mark.asyncio
async def test_grep(ws):
    await _run(
        ws,
        "echo 'hello world\nfoo bar\nhello again' > /data/f.txt",
    )
    result = await _run(ws, "grep hello /data/f.txt")
    assert "hello world" in result
    assert "hello again" in result
    assert "foo bar" not in result


@pytest.mark.asyncio
async def test_wc(ws):
    await _run(ws, "echo 'hello world' > /data/f.txt")
    result = await _run(ws, "wc /data/f.txt")
    assert "1" in result


@pytest.mark.asyncio
async def test_mkdir(ws):
    await _run(ws, "mkdir /data/sub")
    result = await _run(ws, "ls /data/")
    assert "sub" in result


@pytest.mark.asyncio
async def test_mkdir_p(ws):
    await _run(ws, "mkdir -p /data/a/b/c")
    result = await _run(ws, "stat /data/a/b/c")
    assert "directory" in result


@pytest.mark.asyncio
async def test_cp(ws):
    await _run(ws, "echo data > /data/src.txt")
    await _run(ws, "cp /data/src.txt /data/dst.txt")
    result = await _run(ws, "cat /data/dst.txt")
    assert "data" in result


@pytest.mark.asyncio
async def test_mv(ws):
    await _run(ws, "echo data > /data/old.txt")
    await _run(ws, "mv /data/old.txt /data/new.txt")
    result = await _run(ws, "cat /data/new.txt")
    assert "data" in result
    ls_result = await _run(ws, "ls /data/")
    assert "old.txt" not in ls_result


@pytest.mark.asyncio
async def test_rm(ws):
    await _run(ws, "echo data > /data/f.txt")
    await _run(ws, "rm /data/f.txt")
    result = await _run(ws, "ls /data/")
    assert "f.txt" not in result


@pytest.mark.asyncio
async def test_tree(ws):
    await _run(ws, "echo a > /data/a.txt")
    await _run(ws, "mkdir /data/sub")
    await _run(ws, "echo b > /data/sub/b.txt")
    result = await _run(ws, "tree /data/")
    assert "a.txt" in result
    assert "sub" in result
    assert "b.txt" in result


@pytest.mark.asyncio
async def test_find(ws):
    await _run(ws, "echo a > /data/a.txt")
    await _run(ws, "mkdir /data/sub")
    await _run(ws, "echo b > /data/sub/b.py")
    result = await _run(ws, "find /data/ -name '*.py'")
    assert "b.py" in result
    assert "a.txt" not in result


@pytest.mark.asyncio
async def test_du(ws):
    await _run(ws, "echo hello > /data/f.txt")
    result = await _run(ws, "du /data/")
    assert result.strip() != ""


@pytest.mark.asyncio
async def test_pipe(ws):
    await _run(ws, "echo 'a\nb\na\nc\na' > /data/f.txt")
    result = await _run(ws, "grep a /data/f.txt | wc -l")
    assert result.strip() == "3"


@pytest.mark.asyncio
async def test_cd_and_pwd(ws):
    await _run(ws, "echo hi > /data/f.txt")
    await _run(ws, "cd /data/")
    result = await _run(ws, "pwd")
    assert "/data" in result


@pytest.mark.asyncio
async def test_data_persists_across_commands(ws):
    await _run(ws, "echo persistent > /data/p.txt")
    result1 = await _run(ws, "cat /data/p.txt")
    result2 = await _run(ws, "cat /data/p.txt")
    assert result1 == result2 == "persistent\n"


@pytest.mark.asyncio
async def test_get_state_reads_only_a_metacharacter_prefix(redis_prefix):
    mine = RedisVFS(url=REDIS_URL, key_prefix=f"{redis_prefix}[ab]?:")
    neighbour = RedisVFS(url=REDIS_URL, key_prefix=f"{redis_prefix}ax:")
    try:
        await mine._store.clear()
        await neighbour._store.clear()
        await neighbour._store.set_file("/other", b"x")
        await mine._store.set_file("/mine", b"y")
        assert sorted(mine.get_state()["files"]) == ["/mine"]
    finally:
        await mine._store.clear()
        await neighbour._store.clear()
        await mine._store.close()
        await neighbour._store.close()
