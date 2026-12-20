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

import pytest

from mirage.context.session_context import (
    bind_caller,
    current_caller,
    reset_caller,
)
from mirage.core.machine.fs.readdir import read_tree, readdir
from mirage.core.machine.fs.stat import stat_entry
from mirage.errors.types import DotWalkLoop
from mirage.runtime.types import RunAnswer
from mirage.types import PathSpec
from tests.fixtures.machine import JoinedMachine, ScriptedMachine, failed, ok
from tests.fixtures.machine_files import DIR, bound, spec

MISSING = b"find: '/tmp/d': No such file or directory\n"


@pytest.mark.asyncio
async def test_a_directory_on_two_machines_lists_each_name_once():
    a = ScriptedMachine(
        "a", lambda line, data: ok(DIR + b"f 644 1 0 0 0 0 1 0 out.csv\0")
    )
    b = ScriptedMachine(
        "b",
        lambda line, data: ok(
            DIR
            + b"f 644 2 0 0 0 0 1 0 out.csv\0f 644 9 0 0 0 0 1 0 model.bin\0"
        ),
    )
    names = [
        s.name for s in await readdir(bound(a, b), ["a", "b"], spec("/d"))
    ]
    assert names == ["model.bin", "out.csv"]
    assert a.lines[0].endswith(
        "-maxdepth 1 -printf '%y %m %s %T@ %A@ %U %G %n %b %P\\0'"
    )


@pytest.mark.asyncio
async def test_a_directory_only_one_machine_has_lists_there():
    a = ScriptedMachine("a", lambda line, data: failed(MISSING))
    b = ScriptedMachine(
        "b", lambda line, data: ok(DIR + b"f 644 1 0 0 0 0 1 0 x\0")
    )
    names = [
        s.name for s in await readdir(bound(a, b), ["a", "b"], spec("/d"))
    ]
    assert names == ["x"]


@pytest.mark.asyncio
async def test_no_machine_holding_it_is_enoent_and_a_file_is_enotdir():
    a = ScriptedMachine("a", lambda line, data: failed(MISSING))
    with pytest.raises(FileNotFoundError):
        await readdir(bound(a), ["a"], spec("/d"))
    f = ScriptedMachine("f", lambda line, data: ok(b"f 644 1 0 0 0 0 1 0 \0"))
    with pytest.raises(NotADirectoryError):
        await readdir(bound(a, f), ["a", "f"], spec("/d"))


@pytest.mark.asyncio
async def test_a_machine_that_cannot_list_fails_the_listing():
    denied = b"find: '/tmp/d': Permission denied\n"
    a = ScriptedMachine("a", lambda line, data: failed(denied))
    b = ScriptedMachine(
        "b", lambda line, data: ok(DIR + b"f 644 1 0 0 0 0 1 0 x\0")
    )
    with pytest.raises(PermissionError):
        await readdir(bound(a, b), ["a", "b"], spec("/d"))


@pytest.mark.asyncio
async def test_a_listing_keeps_valid_siblings_of_looping_links():
    out = DIR + b"f 644 1 0 0 0 0 1 0 x\0"
    loops = (
        b"find: File system loop detected; '/tmp/d/back' is part of "
        b"the same file system loop as '/tmp/d'.\n"
        b"find: '/tmp/d/a': Too many levels of symbolic links\n"
    )
    a = ScriptedMachine("a", lambda line, data: RunAnswer(1, out, loops))
    assert [
        row.name for row in await readdir(bound(a), ["a"], spec("/d"))
    ] == ["x"]

    joined = JoinedMachine(
        "joined", lambda line, data: RunAnswer(1, out, b"\0" + loops)
    )
    assert [
        row.name
        for row in await readdir(bound(joined), ["joined"], spec("/d"))
    ] == ["x"]
    assert joined.lines[0].startswith("exec 3>&1; err=$(env LC_ALL=C find -L ")

    gone = b"find: '/tmp/d/gone': No such file or directory\n"
    denied = gone + loops + b"find: '/tmp/d/private': Permission denied\n"
    b = ScriptedMachine("b", lambda line, data: RunAnswer(1, out, denied))
    with pytest.raises(PermissionError):
        await readdir(bound(b), ["b"], spec("/d"))

    vanished = ScriptedMachine(
        "vanished", lambda line, data: RunAnswer(1, out, gone)
    )
    with pytest.raises(OSError) as listed:
        await readdir(bound(vanished), ["vanished"], spec("/d"))
    assert listed.value.errno == errno.EIO

    broken = ScriptedMachine(
        "broken", lambda line, data: RunAnswer(1, b"broken", loops)
    )
    with pytest.raises(OSError):
        await readdir(bound(broken), ["broken"], spec("/d"))


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("root", "path", "complaint"),
    [
        (
            "/tmp",
            spec("/d"),
            b"find: File system loop detected; '/tmp/d' is part of "
            b"the same file system loop as '/tmp'.\n",
        ),
        (
            "/tmp",
            spec("/d"),
            b"find: '/tmp/d': Too many levels of symbolic links\n",
        ),
        (
            "/",
            PathSpec.from_str_path("/"),
            b"find: '/': Too many levels of symbolic links\n",
        ),
    ],
)
async def test_a_looping_scope_fails_even_with_a_root_record(
    root, path, complaint
):
    a = ScriptedMachine("a", lambda line, data: RunAnswer(1, DIR, complaint))
    accessor = bound(a, root=root)
    with pytest.raises(DotWalkLoop) as listed:
        await readdir(accessor, ["a"], path)
    assert listed.value.errno == errno.ELOOP
    with pytest.raises(DotWalkLoop):
        await stat_entry(accessor, "a", path)


def listing(*entries: bytes):
    return lambda line, data: ok(DIR + b"".join(entries))


@pytest.mark.asyncio
async def test_a_name_on_two_machines_lists_the_copy_written_last():
    a = ScriptedMachine(
        "a",
        listing(
            b"f 644 1 1700000009 0 0 0 1 0 out.csv\0",
            b"f 644 5 1700000000 0 0 0 1 0 log\0",
        ),
    )
    b = ScriptedMachine(
        "b",
        listing(
            b"f 644 2 1700000000 0 0 0 1 0 out.csv\0",
            b"d 755 4096 1700000004 0 0 0 2 8 log\0",
        ),
    )
    for accessor in (bound(a, b), bound(b, a)):
        found = await readdir(accessor, accessor.names(), spec("/d"))
        assert [(s.name, s.size) for s in found] == [
            ("log", None),
            ("out.csv", 1),
        ]


@pytest.mark.asyncio
async def test_copies_written_together_list_the_command_s_machine_s():
    a = ScriptedMachine("a", listing(b"f 644 1 5 0 0 0 1 0 x\0"))
    b = ScriptedMachine("b", listing(b"f 644 2 5 0 0 0 1 0 x\0"))
    accessor = bound(a, b)
    found = await readdir(accessor, ["a", "b"], spec("/d"))
    assert [s.size for s in found] == [1]
    token = bind_caller(current_caller().changed({"preferred_machine": "b"}))
    try:
        found = await readdir(accessor, ["a", "b"], spec("/d"))
        assert [s.size for s in found] == [2]
    finally:
        reset_caller(token)


@pytest.mark.asyncio
async def test_tree_merges_every_machine_and_leaves_a_failure_to_the_walk():
    a = ScriptedMachine(
        "a",
        listing(b"f 644 1 0 0 0 0 1 0 x\0", b"f 644 1 7 0 0 0 1 0 s/both\0"),
    )
    b = ScriptedMachine(
        "b",
        listing(b"f 644 2 0 0 0 0 1 0 y\0", b"f 644 2 9 0 0 0 1 0 s/both\0"),
    )
    accessor = bound(a, b)
    found = await read_tree(accessor, ["a", "b"], spec("/d"))
    assert found is not None
    assert sorted(found) == ["s/both", "x", "y"]
    assert (found["s/both"].machine, found["s/both"].written_ms) == ("b", 9000)
    gone = ScriptedMachine("gone", lambda line, data: failed(b"find: lost\n"))
    assert await read_tree(bound(a, gone), ["a", "gone"], spec("/d")) is None


@pytest.mark.asyncio
async def test_a_newer_file_over_another_machine_s_folder_is_not_listed():
    a = ScriptedMachine("a", listing(b"f 644 1 0 0 0 0 1 0 in\0"))
    newer = ScriptedMachine(
        "newer", lambda line, data: ok(b"f 644 1 1700000009 0 0 0 1 0 \0")
    )
    with pytest.raises(NotADirectoryError):
        await readdir(bound(a, newer), ["a", "newer"], spec("/d"))
    older = ScriptedMachine(
        "older", lambda line, data: ok(b"f 644 1 5 0 0 0 1 0 \0")
    )
    found = await readdir(bound(a, older), ["a", "older"], spec("/d"))
    assert [s.name for s in found] == ["in"]


@pytest.mark.asyncio
async def test_tree_lists_nothing_below_a_name_whose_copy_shown_is_a_file():
    a = ScriptedMachine(
        "a",
        listing(
            b"d 755 4096 3 0 0 0 2 8 x\0",
            b"f 644 1 3 0 0 0 1 0 x/y\0",
            b"f 644 1 3 0 0 0 1 0 z\0",
        ),
    )
    b = ScriptedMachine("b", listing(b"f 644 2 9 0 0 0 1 0 x\0"))
    found = await read_tree(bound(a, b), ["a", "b"], spec("/d"))
    assert found is not None
    assert sorted(found) == ["x", "z"]
    assert found["x"].machine == "b"


@pytest.mark.asyncio
async def test_a_kernel_s_view_lists_as_the_command_s_machine_has_it():
    a = ScriptedMachine(
        "a",
        listing(
            b"d 555 0 3 0 0 0 2 0 proc\0",
            b"f 444 1 3 0 0 0 1 0 proc/uptime\0",
        ),
    )
    b = ScriptedMachine(
        "b",
        listing(
            b"d 555 0 9 0 0 0 7 0 proc\0",
            b"f 444 2 9 0 0 0 1 0 proc/uptime\0",
            b"f 444 2 9 0 0 0 1 0 proc/only-b\0",
        ),
    )
    accessor = bound(a, b, root="/")
    root = PathSpec.from_str_path("/", "")
    listed = await readdir(accessor, ["a", "b"], root)
    assert [(s.name, s.nlink) for s in listed if s.name == "proc"] == [
        ("proc", 2)
    ]
    found = await read_tree(accessor, ["a", "b"], root)
    assert found is not None
    assert sorted(found) == ["proc", "proc/uptime"]
    assert found["proc/uptime"].machine == "a"
    token = bind_caller(current_caller().changed({"preferred_machine": "b"}))
    try:
        found = await read_tree(accessor, ["a", "b"], root)
        assert found is not None
        assert sorted(found) == ["proc", "proc/only-b", "proc/uptime"]
    finally:
        reset_caller(token)


@pytest.mark.asyncio
async def test_a_permission_denial_on_a_not_found_path_stays_permission_error():
    a = ScriptedMachine(
        "a",
        lambda line, data: RunAnswer(
            1,
            b"d 755 4096 0 0 0 0 2 8 \0",
            b"find: '/tmp/not found': Permission denied\n",
        ),
    )
    with pytest.raises(PermissionError):
        await readdir(bound(a), ["a"], spec("/not found"))
