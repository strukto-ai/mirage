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
from contextlib import nullcontext
from typing import Any

import pytest

from mirage.accessor.responses import (
    CommandAnswers,
    FoundPaths,
    ListingBodies,
    ResponseCache,
)
from mirage.cache.index.scope import command_scope
from mirage.context.session_context import (
    ListingRead,
    bind_caller,
    current_caller,
    reset_caller,
)
from mirage.types import FileChangeKind, ReadPolicy, ReadSpec


class _Service:
    def __init__(self) -> None:
        self.asked = 0

    async def answer(self) -> int:
        self.asked += 1
        return self.asked


@pytest.mark.asyncio
async def test_an_ungoverned_answer_is_kept_until_cleared():
    service, cache = _Service(), ResponseCache[str, int]()
    assert await cache.get("q", service.answer) == 1
    assert await cache.get("q", service.answer) == 1
    cache.clear()
    assert await cache.get("q", service.answer) == 2


@pytest.mark.asyncio
async def test_a_fresh_mount_keeps_nothing():
    service, cache = _Service(), ResponseCache[str, int]()
    cache.govern(ReadSpec(policy=ReadPolicy.FRESH))
    assert await cache.get("q", service.answer) == 1
    assert await cache.get("q", service.answer) == 2


@pytest.mark.asyncio
async def test_a_bounded_mount_keeps_an_answer_within_its_bound(monkeypatch):
    now = [100.0]
    monkeypatch.setattr(
        "mirage.accessor.responses.time.monotonic", lambda: now[0]
    )
    service, cache = _Service(), ResponseCache[str, int]()
    cache.govern(ReadSpec(policy=ReadPolicy.BOUNDED, ttl=30))
    assert await cache.get("q", service.answer) == 1
    now[0] = 129.0
    assert await cache.get("q", service.answer) == 1
    now[0] = 130.0
    assert await cache.get("q", service.answer) == 2


@pytest.mark.asyncio
async def test_the_strictest_bound_wins(monkeypatch):
    # The client's own bound when it is shorter, and the shorter of two
    # mounts' bounds for a client two mounts govern.
    now = [0.0]
    monkeypatch.setattr(
        "mirage.accessor.responses.time.monotonic", lambda: now[0]
    )
    service, cache = _Service(), ResponseCache[str, int](5)
    cache.govern(ReadSpec(policy=ReadPolicy.BOUNDED, ttl=600))
    cache.govern(ReadSpec(policy=ReadPolicy.BOUNDED, ttl=60))
    assert await cache.get("q", service.answer) == 1
    now[0] = 5.0
    assert await cache.get("q", service.answer) == 2


@pytest.mark.asyncio
async def test_an_answer_is_kept_from_when_it_arrives(monkeypatch):
    # A fetch slower than the bound is kept for the bound once it lands,
    # as the file cache keeps a read from when it lands.
    now = [0.0]
    monkeypatch.setattr(
        "mirage.accessor.responses.time.monotonic", lambda: now[0]
    )
    service, cache = _Service(), ResponseCache[str, int](1)

    async def slow() -> int:
        now[0] += 5.0
        return await service.answer()

    assert await cache.get("q", slow) == 1
    now[0] = 5.5
    assert await cache.get("q", slow) == 1
    now[0] = 6.0
    assert await cache.get("q", slow) == 2


@pytest.mark.asyncio
async def test_a_stricter_mount_drops_what_a_looser_one_kept():
    # Kept under a 600 s bound, an answer would outlive a 30 s one.
    service, cache = _Service(), ResponseCache[str, int]()
    cache.govern(ReadSpec(policy=ReadPolicy.BOUNDED, ttl=600))
    assert await cache.get("q", service.answer) == 1
    cache.govern(ReadSpec(policy=ReadPolicy.BOUNDED, ttl=30))
    assert await cache.get("q", service.answer) == 2


@pytest.mark.asyncio
async def test_an_answer_that_raced_a_clear_is_not_kept():
    # The clear may be for the very write the answer predates.
    cache = ResponseCache[str, str]()
    started, release = asyncio.Event(), asyncio.Event()

    async def slow() -> str:
        started.set()
        await release.wait()
        return "before"

    asking = asyncio.create_task(cache.get("q", slow))
    await started.wait()
    cache.clear()
    release.set()
    assert await asking == "before"

    async def after() -> str:
        return "after"

    assert await cache.get("q", after) == "after"


@pytest.mark.asyncio
async def test_listed_bodies_belong_to_one_command_and_respect_invalidation():
    bodies = ListingBodies()
    bodies.collector()("x", b"outside")
    assert bodies.find("x") is None
    async with command_scope():
        keep = bodies.collector()
        keep("x", b"listed")
        assert bodies.find("x") == b"listed"
    async with command_scope():
        assert bodies.find("x") is None
        keep = bodies.collector()
        bodies.clear()
        keep("x", b"late")
        assert bodies.find("x") is None
        bodies.govern(ReadSpec(policy=ReadPolicy.FRESH))
        bodies.collector()("x", b"fresh")
        assert bodies.find("x") is None


@pytest.mark.asyncio
async def test_listed_bodies_share_file_and_byte_bounds_across_listings():
    bodies = ListingBodies()
    async with command_scope():
        keep = bodies.collector()
        keep("a", bytes(1 << 20))
        bodies.collector()("b", b"x")
        assert bodies.find("b") is None
        keep("a", bytes((1 << 20) + 1))
        assert bodies.find("a") is None
        for i in range(4096):
            keep(str(i), b"")
        bodies.collector()("b", b"x")
        assert bodies.find("4095") == b""
        assert bodies.find("b") is None
    async with command_scope():
        bodies.collector()("b", b"x")
        assert bodies.find("b") == b"x"


@pytest.mark.asyncio
async def test_a_listed_body_takes_the_place_of_those_a_read_has_had():
    bodies = ListingBodies()
    half = bytes(1 << 19)
    async with command_scope():
        keep = bodies.collector()
        keep("a", half)
        keep("b", half)
        keep("c", b"x")
        assert bodies.find("c") is None
        assert bodies.find("b") == half
        assert bodies.find("a") == half
        keep("c", b"x")
        assert (bodies.find("b"), bodies.find("a")) == (None, half)
        assert bodies.find("c") == b"x"


@pytest.mark.asyncio
async def test_listed_bodies_expire_from_arrival_not_from_last_hit(
    monkeypatch,
):
    now = [0.0]
    monkeypatch.setattr(
        "mirage.accessor.responses.time.monotonic", lambda: now[0]
    )
    bodies = ListingBodies()
    bodies.govern(ReadSpec(policy=ReadPolicy.BOUNDED, ttl=60))
    async with command_scope():
        keep = bodies.collector()
        now[0] = 10.0
        keep("x", b"listed")
        now[0] = 69.0
        assert bodies.find("x") == b"listed"
        now[0] = 70.0
        assert bodies.find("x") is None


class _Api:
    """A service answering each request with how many it has had."""

    def __init__(self) -> None:
        self.asked: list[str] = []

    async def send(self, read: str) -> Any:
        self.asked.append(read)
        return len(self.asked) if read == "json" else str(len(self.asked))


def _governed(answers: CommandAnswers) -> CommandAnswers:
    answers.govern(ReadSpec(policy=ReadPolicy.BOUNDED, ttl=600))
    return answers


@pytest.mark.asyncio
async def test_a_command_asks_its_service_each_question_once():
    api, answers = _Api(), _governed(CommandAnswers())
    async with command_scope():
        assert await answers.ask(["a", {"x": 1, "y": 2}], api.send) == 1
        assert await answers.ask(["a", {"y": 2, "x": 1}], api.send) == 1
        assert await answers.ask(["b"], api.send) == 2
        # A command run inside it asks for itself.
        async with command_scope():
            assert await answers.ask(["b"], api.send) == 3
        assert await answers.ask(["b"], api.send) == 2
    async with command_scope():
        assert await answers.ask(["b"], api.send) == 4
    assert api.asked == ["text"] * 4


@pytest.mark.asyncio
@pytest.mark.parametrize("who", ["a cli", "no command", "a fresh mount"])
async def test_a_client_with_nothing_to_keep_sends_every_request(who):
    api, answers = _Api(), CommandAnswers()
    if who != "a cli":
        answers.govern(
            ReadSpec(
                policy=ReadPolicy.FRESH
                if who == "a fresh mount"
                else ReadPolicy.BOUNDED
            )
        )
    async with nullcontext() if who == "no command" else command_scope():
        assert await answers.ask(["q"], api.send) == 1
        assert await answers.ask(["q"], api.send) == 2
    assert api.asked == ["json", "json"]


@pytest.mark.asyncio
async def test_a_live_call_asks_again_and_its_answer_is_the_one_kept():
    api, answers = _Api(), _governed(CommandAnswers())
    async with command_scope():
        assert await answers.ask(["q"], api.send) == 1
        token = bind_caller(
            current_caller().changed(
                {"listing_read": ListingRead(direct=True)}
            )
        )
        try:
            assert await answers.ask(["q"], api.send) == 2
        finally:
            reset_caller(token)
        assert await answers.ask(["q"], api.send) == 2


@pytest.mark.asyncio
async def test_an_answer_serves_half_a_minute_and_a_change_drops_it(
    monkeypatch,
):
    now = [0.0]
    monkeypatch.setattr(
        "mirage.accessor.responses.time.monotonic", lambda: now[0]
    )
    api, answers = _Api(), _governed(CommandAnswers())
    async with command_scope():
        await answers.ask(["q"], api.send)
        now[0] = 29.0
        assert await answers.ask(["q"], api.send) == 1
        now[0] = 30.0
        assert await answers.ask(["q"], api.send) == 2
        answers.changed("any/path", FileChangeKind.UPDATE)
        assert await answers.ask(["q"], api.send) == 3


@pytest.mark.asyncio
async def test_old_answers_give_way_to_new_ones():
    page = '"' + "x" * (3 << 20) + '"'
    answers = _governed(CommandAnswers())
    asked: list[str] = []

    async def ask(name: str) -> None:
        async def send(read: str) -> str:
            asked.append(name)
            return page

        await answers.ask([name], send)

    async with command_scope():
        for name in ("a", "b", "c", "c", "b", "a"):
            await ask(name)
    assert asked == ["a", "b", "c", "a"]


@pytest.mark.asyncio
async def test_what_a_command_keeps_goes_with_it():
    answers = _governed(CommandAnswers())
    async with command_scope():
        await answers.ask(["q"], _Api().send)
        held = answers._held
        assert len(held) == 1
    assert len(held) == 0


def _found() -> FoundPaths:
    found = FoundPaths()
    found.govern(ReadSpec(policy=ReadPolicy.BOUNDED, ttl=600))
    return found


@pytest.mark.asyncio
async def test_a_look_counts_for_a_second_and_a_known_folder_for_longer(
    monkeypatch,
):
    now = [0.0]
    monkeypatch.setattr(
        "mirage.accessor.responses.time.monotonic", lambda: now[0]
    )
    found = _found()
    async with command_scope():
        found.note("a", True)
        found.note("b", False)
        assert (found.look("a"), found.look("b")) == (True, False)
        assert (found.look("c"), found.folder("b")) == (None, False)
        now[0] = 1.0
        assert (found.look("a"), found.look("b")) == (None, None)
        assert found.folder("a")
        now[0] = 30.0
        assert not found.folder("a")


@pytest.mark.asyncio
async def test_a_path_written_makes_the_folders_above_it_and_unmakes_none():
    found = _found()
    async with command_scope():
        found.note("a", True)
        for path in ("a/b", "a/b/c", "a/b/c/d", "z"):
            found.note(path, False)
        found.changed("a/b/c", FileChangeKind.CREATE)
        assert found.folder("a")
        assert [found.look(p) for p in ("a/b", "a/b/c", "a/b/c/d", "z")] == [
            None,
            None,
            None,
            False,
        ]


@pytest.mark.asyncio
@pytest.mark.parametrize("path", ["a/b", "", None])
async def test_a_path_removed_may_take_the_folders_around_it(path):
    found = _found()
    async with command_scope():
        for folder in ("a", "a/b", "a/b/c", "z"):
            found.note(folder, True)
        found.changed(path, FileChangeKind.DELETE)
        known = [p for p in ("a", "a/b", "a/b/c", "z") if found.folder(p)]
    assert known == (["z"] if path else [])


@pytest.mark.asyncio
async def test_a_commands_change_drops_what_the_others_found():
    found, noted, changed = _found(), asyncio.Event(), asyncio.Event()

    async def looks() -> bool | None:
        async with command_scope():
            found.note("a", False)
            noted.set()
            await changed.wait()
            return found.look("a")

    async def writes() -> bool:
        async with command_scope():
            await noted.wait()
            found.note("b", True)
            found.changed("a/x", FileChangeKind.CREATE)
            changed.set()
            return found.folder("b")

    assert await asyncio.gather(looks(), writes()) == [None, True]
