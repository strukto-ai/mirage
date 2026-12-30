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

import pytest

from tests.fixtures.copy_strategies import run, run_primitive


@pytest.mark.asyncio
async def test_recursive_into_nested_subtree_refused():
    files = {"/d/a.txt": b"AAA"}
    _, io = await run(
        files, {"/d", "/d/sub"}, ["/d", "/d/sub"], recursive=True
    )
    assert io.exit_code == 1
    assert b"into itself" in io.stderr
    assert set(files) == {"/d/a.txt", "/d/sub/d/a.txt"}


@pytest.mark.asyncio
async def test_primitive_recursive_read_failure_copies_rest():
    files = {"/src/t/a.txt": b"A", "/src/t/nr.txt": b"NR"}
    dirs = {"/src", "/src/t", "/d"}
    _, io = await run_primitive(
        files,
        dirs,
        ["/src/t", "/d/t"],
        recursive=True,
        read_fails={"/src/t/nr.txt": PermissionError("/src/t/nr.txt")},
    )
    assert io.exit_code == 1
    assert io.stderr == (
        b"cp: cannot open '/src/t/nr.txt' for reading: Permission denied\n"
    )
    assert files["/d/t/a.txt"] == b"A"
    assert "/d/t/nr.txt" not in files


@pytest.mark.asyncio
async def test_primitive_refused_destination_probe_skips_only_its_tree():
    # A merge stats each destination it may find taken; one the backend
    # refuses is that directory's error, and the next source still copies.
    files = {"/src/t/sub/x": b"X", "/src/u/y": b"Y"}
    dirs = {"/src", "/src/t", "/src/t/sub", "/src/u", "/d", "/d/t"}
    _, io = await run_primitive(
        files,
        dirs,
        ["/src/t", "/src/u", "/d"],
        recursive=True,
        stat_fails={"/d/t/sub": PermissionError("/d/t/sub")},
    )
    assert io.exit_code == 1
    assert io.stderr == (
        b"cp: cannot create directory '/d/t/sub': Permission denied\n"
    )
    assert "/d/t/sub/x" not in files
    assert files["/d/u/y"] == b"Y"


def test_cp_a(env):
    env.create_file("src/a.txt", b"aaa")
    env.run("cp -a /data/src/ /data/dst/")
    assert env.run("cat /data/dst/a.txt") == "aaa"


def test_cp_r(env):
    env.create_file("src/a.txt", b"hello")
    env.run("cp -r /data/src /data/dst")
    result = env.run("cat /data/dst/a.txt")
    assert "hello" in result


def test_cp_R(env):
    env.create_file("src/a.txt", b"hello")
    env.run("cp -R /data/src /data/dst2")
    result = env.run("cat /data/dst2/a.txt")
    assert "hello" in result
