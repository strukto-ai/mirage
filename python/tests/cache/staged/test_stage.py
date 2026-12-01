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

from mirage.cache.staged.stage import Stage, StagedRoom
from mirage.cache.types import OwnRead
from mirage.errors.types import QuotaExceededError
from mirage.types import PathSpec


def _p(virtual: str) -> PathSpec:
    return PathSpec.from_str_path(virtual)


def test_a_held_file_keeps_the_version_its_first_write_was_based_on():
    stage = Stage(StagedRoom(100))
    stage.hold(_p("/d/a"), "/d/", b"one", "v1")
    stage.hold(_p("/d/a"), "/d/", b"two", "v2")
    held = stage.held("/d/a")
    assert held is not None
    assert (held.data, held.base) == (b"two", "v1")


def test_a_file_only_appended_to_takes_the_version_of_its_first_whole_write():
    # An append depends on no version, so the whole write that follows
    # is the change the landing checks.
    stage = Stage(StagedRoom(100))
    stage.hold(_p("/d/log"), "/d/", b"x", None, appended=True)
    stage.hold(_p("/d/log"), "/d/", b"whole", OwnRead.ABSENT)
    held = stage.held("/d/log")
    assert held is not None
    assert (held.appended, held.base) == (False, OwnRead.ABSENT)


def test_units_share_one_room_and_a_write_past_it_is_edquot():
    room = StagedRoom(10)
    first, second = Stage(room), Stage(room)
    first.hold(_p("/d/a"), "/d/", b"123456", None)
    with pytest.raises(QuotaExceededError):
        second.hold(_p("/d/b"), "/d/", b"12345", None)
    second.hold(_p("/d/b"), "/d/", b"1234", None)
    assert room.held == 10


def test_rewriting_a_held_file_charges_only_what_it_grows_by():
    room = StagedRoom(10)
    stage = Stage(room)
    stage.hold(_p("/d/a"), "/d/", b"12345678", None)
    stage.hold(_p("/d/a"), "/d/", b"1234567890", None)
    stage.hold(_p("/d/a"), "/d/", b"12", None)
    assert room.held == 2


def test_released_files_give_their_room_back():
    room = StagedRoom(10)
    stage = Stage(room)
    stage.hold(_p("/d/a"), "/d/", b"12345", None)
    stage.release(stage.files())
    assert (room.held, bool(stage)) == (0, False)


def test_a_file_held_again_after_it_was_taken_stays_held():
    # A landing takes a snapshot of the files; one the unit writes again
    # while it lands is the newer write, which stays for the next landing.
    room = StagedRoom(100)
    stage = Stage(room)
    stage.hold(_p("/d/a"), "/d/", b"old", None)
    taken = stage.files()
    stage.hold(_p("/d/a"), "/d/", b"newer", None)
    stage.release(taken)
    held = stage.held("/d/a")
    assert held is not None and held.data == b"newer"
    assert room.held == 5


def test_drop_ends_the_unit_and_lands_nothing():
    room = StagedRoom(100)
    stage = Stage(room)
    stage.hold(_p("/d/a"), "/d/", b"abc", None)
    stage.drop()
    assert (stage.open, bool(stage), room.held) == (False, False, 0)


def test_under_and_names_in_find_held_files_by_place():
    stage = Stage(StagedRoom(100))
    for virtual in ("/d/a", "/d/sub/b", "/d/subway", "/e/c"):
        stage.hold(_p(virtual), "/", b"x", None)
    assert [f.path.virtual for f in stage.under("/d/sub")] == ["/d/sub/b"]
    assert sorted(stage.names_in("/d")) == ["/d/a", "/d/subway"]
    assert stage.names_in("/d/sub/") == ["/d/sub/b"]


def test_a_resize_is_refused_before_its_bytes_by_the_room_left():
    # What the file holds now is given back first, and nothing is held.
    room = StagedRoom(10)
    stage = Stage(room)
    stage.hold(_p("/d/a"), "/d/", b"123456", None)
    stage.ensure_room(_p("/d/a"), 10)
    with pytest.raises(QuotaExceededError):
        stage.ensure_room(_p("/d/a"), 11)
    with pytest.raises(QuotaExceededError):
        stage.ensure_room(_p("/d/b"), 5)
    assert room.held == 6


@pytest.mark.asyncio
async def test_writes_of_one_held_file_take_turns():
    stage = Stage(StagedRoom(100))
    order: list[str] = []

    async def write(name: str, path: str) -> None:
        async with stage.writing(path):
            order.append(f"{name}+")
            await asyncio.sleep(0)
            order.append(f"{name}-")

    await asyncio.gather(write("a", "/d/f"), write("b", "/d/f"))
    assert order == ["a+", "a-", "b+", "b-"]
    order.clear()
    await asyncio.gather(write("a", "/d/f"), write("b", "/d/g"))
    assert order == ["a+", "b+", "a-", "b-"]
