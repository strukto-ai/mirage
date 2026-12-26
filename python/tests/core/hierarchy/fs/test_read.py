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

import pytest

from mirage.core.hierarchy.fs.read import make_read, make_read_range, per_kind
from mirage.core.hierarchy.scope import ScopeMatch
from mirage.types import FileStat, FileType, PathSpec
from tests.core.hierarchy.conftest import (
    FakeClient,
    detect_scope,
    spec,
)


async def _read_note(
    client: FakeClient,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
) -> bytes:
    return f"{match.slots['room']}:{match.slots['note']}".encode()


async def _read_note_window(
    client: FakeClient,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
    limit: int | None,
    offset: int | None,
) -> bytes:
    return f"{match.slots['note']}:{limit}:{offset}".encode()


READ = make_read(detect_scope, {"note": _read_note})


def test_reader_gets_the_slots(client):
    out = asyncio.run(READ(client, spec("/rooms/red/a.json")))
    assert out == b"red:a"


def test_directories_that_exist_by_construction_read_as_eisdir(client):
    # The root and a probed=False scope provably exist, so reading one
    # as a file is EISDIR rather than absent.
    for path in ("/", "/rooms"):
        with pytest.raises(IsADirectoryError):
            asyncio.run(READ(client, spec(path)))


def test_everything_else_is_enoent(client):
    # A probed directory shape is no proof the node exists, so a read
    # there reports absence, matching GNU's wording for a missing name.
    for path in ("/rooms/red", "/rooms/.red/a.json", "/halls"):
        with pytest.raises(FileNotFoundError):
            asyncio.run(READ(client, spec(path)))


def test_windowed_reader_receives_the_window(client):
    read = make_read(detect_scope, {}, windowed={"note": _read_note_window})
    out = asyncio.run(
        read(client, spec("/rooms/red/a.json"), limit=5, offset=2)
    )
    assert out == b"a:5:2"
    out = asyncio.run(read(client, spec("/rooms/red/a.json")))
    assert out == b"a:None:None"


def test_plain_reader_ignores_the_window(client):
    out = asyncio.run(READ(client, spec("/rooms/red/a.json"), limit=3))
    assert out == b"red:a"


async def _read_note_range(
    client: FakeClient,
    match: ScopeMatch,
    path: PathSpec,
    entry: FileStat | None,
    parent: FileStat | None,
    offset: int,
    size: int | None,
) -> bytes:
    return f"ranged:{match.slots['note']}:{offset}:{size}".encode()


READ_RANGE = make_read_range(
    detect_scope, READ, ranged={"tagged": _read_note_range}
)


def test_ranged_reader_pushes_the_window_to_the_source(client):
    # "tagged" names a ranged reader, so the window reaches it verbatim.
    ranged = make_read_range(
        detect_scope, READ, ranged={"note": _read_note_range}
    )
    out = asyncio.run(
        ranged(client, spec("/rooms/red/a.json"), offset=2, size=5)
    )
    assert out == b"ranged:a:2:5"


def test_unranged_kind_slices_the_full_read(client):
    out = asyncio.run(
        READ_RANGE(client, spec("/rooms/red/a.json"), offset=1, size=3)
    )
    # The full read rendered "red:a"; the window is taken after the fact.
    assert out == b"ed:"


def test_ranged_read_defaults_to_the_whole_file(client):
    out = asyncio.run(READ_RANGE(client, spec("/rooms/red/a.json")))
    assert out == b"red:a"


PROVEN_READ = make_read(detect_scope, {"note": _read_note}, parented=True)


def test_a_read_proves_its_parent_by_its_row(client):
    # No listing names "green": the read is ENOENT for the file itself,
    # and its reader never runs.
    with pytest.raises(FileNotFoundError) as caught:
        asyncio.run(PROVEN_READ(client, spec("/rooms/green/a.json")))
    assert caught.value.filename == "/h/rooms/green/a.json"
    room = FileStat(name="red", type=FileType.DIRECTORY)
    out = asyncio.run(
        PROVEN_READ(client, spec("/rooms/red/z.json"), None, room)
    )
    # The parent is proven; the file stays the reader's to prove.
    assert out == b"red:z"


def test_a_read_that_proves_no_parent_trusts_the_path(client):
    out = asyncio.run(READ(client, spec("/rooms/green/a.json")))
    assert out == b"green:a"
    assert client.calls == []


async def _note_lines(
    client: FakeClient, match: ScopeMatch, path: PathSpec, n: int
) -> bytes:
    return f"{match.slots['note']}:{n}".encode()


def test_per_kind_answers_its_kinds_after_the_guard(client):
    guarded: list[str] = []

    async def guard(client, match, virtual):
        guarded.append(virtual)

    first = per_kind(detect_scope, {"note": _note_lines}, guard=guard)
    out = asyncio.run(first(client, spec("/rooms/red/a.json"), 3))
    assert out == b"a:3"
    assert guarded == ["/h/rooms/red/a.json"]


async def _unexpected_guard(
    client: FakeClient, match: ScopeMatch, virtual: str
) -> None:
    raise AssertionError("no guard for a kind with no answer")


async def _missing_guard(
    client: FakeClient, match: ScopeMatch, virtual: str
) -> None:
    raise FileNotFoundError(virtual)


def test_per_kind_is_none_for_any_other_kind_without_the_guard(client):
    first = per_kind(
        detect_scope, {"note": _note_lines}, guard=_unexpected_guard
    )
    assert asyncio.run(first(client, spec("/rooms/red"), 3)) is None


def test_per_kind_raises_what_the_guard_raises(client):
    first = per_kind(detect_scope, {"note": _note_lines}, guard=_missing_guard)
    with pytest.raises(FileNotFoundError):
        asyncio.run(first(client, spec("/rooms/red/a.json"), 3))
