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

from mirage.mount.changes import SERVED_BY, RecentChanges
from mirage.utils.clock import ManualClock


def served_by(machine, changes, path):
    token = SERVED_BY.set(machine)
    try:
        changes.note(path)
    finally:
        SERVED_BY.reset(token)


@pytest.mark.asyncio
async def test_a_change_another_made_is_waited_out_to_the_window():
    clock = ManualClock()
    changes = RecentChanges(clock, 1)
    changes.note("/data/f")
    clock.advance(0.25)
    await changes.wait_out({"/data": 0.0}, "box")
    assert clock.monotonic() == 1.0


@pytest.mark.asyncio
async def test_a_machines_own_change_is_waited_out_only_by_the_others():
    clock = ManualClock()
    changes = RecentChanges(clock, 1)
    served_by("box", changes, "/data/f")
    await changes.wait_out({"/data": 0.0}, "box")
    assert clock.monotonic() == 0.0
    await changes.wait_out({"/data": 0.0}, "gpu")
    assert clock.monotonic() == 1.0


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("path", "waited"),
    [
        ("/data", True),
        ("/data/a/b", True),
        ("/", True),
        ("/database/x", False),
        ("/dev/null", False),
        ("/tmp/x", False),
    ],
)
async def test_only_a_change_reaching_a_served_prefix_is_waited_out(
    path, waited
):
    clock = ManualClock()
    changes = RecentChanges(clock, 1)
    changes.note(path)
    await changes.wait_out({"/data": 0.0}, "box")
    assert clock.monotonic() == (1.0 if waited else 0.0)


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["/", "/data"])
async def test_a_hosts_own_drop_is_waited_out_and_reaches_no_reader(path):
    clock = ManualClock()
    changes = RecentChanges(clock, 1)
    changes.note("/data/g")
    count = changes.count
    clock.advance(0.5)
    changes.note(path, dropped=True)
    assert changes.count == count
    assert not changes.reached_since(0, ["/data/f"])
    assert changes.reached_since(0, ["/data/g"])
    await changes.wait_out({"/data": 0.0}, "box")
    assert clock.monotonic() == 1.5
    changes.note("/data/f")
    assert not changes.reached_since(0, ["/other"])
    assert changes.reached_since(count, ["/data/f"])


@pytest.mark.asyncio
async def test_a_change_older_than_the_window_is_not_waited_out():
    clock = ManualClock()
    changes = RecentChanges(clock, 1)
    changes.note("/data/f")
    clock.advance(1)
    await changes.wait_out({"/data": 0.0}, "box")
    assert clock.monotonic() == 1.0


@pytest.mark.asyncio
async def test_a_change_made_before_its_mount_began_is_not_waited_out():
    clock = ManualClock()
    changes = RecentChanges(clock, 1)
    changes.note("/data/f")
    clock.advance(0.25)
    await changes.wait_out({"/data": changes.now()}, "box")
    assert clock.monotonic() == 0.25


@pytest.mark.parametrize(
    ("path", "reached"),
    [
        ("/data/f", True),
        ("/data", True),
        ("/", True),
        ("/data/f/x", True),
        ("/data/g", False),
        ("/data/f2", False),
    ],
)
@pytest.mark.parametrize("age", [0, 1])
def test_a_change_since_the_count_reaches_the_file_it_overlaps(
    path, reached, age
):
    clock = ManualClock()
    changes = RecentChanges(clock, 1)
    changes.note("/elsewhere")
    count = changes.count
    changes.note(path)
    clock.advance(age)
    assert changes.reached_since(count, ["/data/f"]) is reached


@pytest.mark.parametrize("age", [0, 1])
@pytest.mark.parametrize(
    "changed,reached",
    [
        ("/", True),
        ("/data", True),
        ("/data/d/", True),
        ("/data/d/f", False),
        ("/data/dd", False),
    ],
)
def test_a_change_at_or_above_a_path_is_told_from_one_below_it(
    changed, reached, age
):
    clock = ManualClock()
    changes = RecentChanges(clock, 1)
    changes.note(changed)
    clock.advance(age)
    assert changes.reached_since(0, ["/data/d"], above=True) is reached


def test_a_change_before_the_count_reaches_nothing_read_after_it():
    changes = RecentChanges(ManualClock(), 1)
    changes.note("/data/f")
    count = changes.count
    assert changes.reached_since(count, ["/data/f"]) is False
    changes.note("/data/g")
    assert changes.reached_since(count, ["/data/f"]) is False


@pytest.mark.parametrize("spelling", ["/data/link", "/other/real"])
@pytest.mark.parametrize("age", [0, 1])
def test_either_spelling_of_a_read_file_is_reached(spelling, age):
    clock = ManualClock()
    changes = RecentChanges(clock, 1)
    changes.note(spelling)
    clock.advance(age)
    assert changes.reached_since(0, ["/data/link", "/other/real"])


def test_expired_paths_move_to_the_newest_position_on_repeat():
    clock = ManualClock()
    changes = RecentChanges(clock, 1)
    changes.note("/data/hot/")
    for index in range(127):
        changes.note(f"/other{index}")
    changes.note("/data/hot")
    clock.advance(1)
    assert not changes.reached_since(0, ["/untouched"])

    changes.note("/other-new")
    clock.advance(1)
    assert changes.reached_since(1, ["/untouched"])
    assert not changes.reached_since(2, ["/untouched"])
    assert changes.reached_since(2, ["/data/hot"])


def test_expired_siblings_fold_into_their_directory():
    clock = ManualClock()
    changes = RecentChanges(clock, 1)
    for index in range(200):
        changes.note(f"/w/f{index}")
    clock.advance(1)
    assert not changes.reached_since(0, ["/m"])
    assert changes.reached_since(0, ["/w/f0"])
    assert changes.reached_since(199, ["/w/f199"])
    assert not changes.reached_since(200, ["/w"])


def test_expired_paths_sharing_only_the_root_are_forgotten():
    clock = ManualClock()
    changes = RecentChanges(clock, 1)
    for index in range(129):
        changes.note(f"/top{index}")
    clock.advance(1)
    assert changes.reached_since(0, ["/untouched"])
    assert not changes.reached_since(1, ["/untouched"])
    assert changes.reached_since(1, ["/top1"])


def test_expired_paths_are_bounded_by_utf8_bytes():
    clock = ManualClock()
    changes = RecentChanges(clock, 1)
    changes.note("/one/" + "é" * (16 * 1024))
    newest = "/two/" + "é" * (16 * 1024)
    changes.note(newest)
    clock.advance(1)
    assert changes.reached_since(0, ["/untouched"])
    assert not changes.reached_since(1, ["/untouched"])
    assert changes.reached_since(1, [newest])


def test_an_unretainable_path_keeps_later_evictions_conservative():
    clock = ManualClock()
    changes = RecentChanges(clock, 1)
    changes.note("/old")
    changes.note("/" + "é" * (32 * 1024))
    clock.advance(1)
    assert changes.reached_since(1, ["/untouched"])
    assert not changes.reached_since(2, ["/untouched"])

    for index in range(128):
        changes.note(f"/other/{index}")
    clock.advance(1)
    assert changes.reached_since(1, ["/untouched"])
    assert not changes.reached_since(2, ["/untouched"])
    assert changes.reached_since(2, ["/other/0"])
