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
import json
import math
import time
from collections.abc import Awaitable, Callable, Hashable
from typing import Any, Generic, Literal, TypeVar
from weakref import WeakKeyDictionary

from mirage.cache.index.constants import LISTING_TRUST_WINDOW, MEMORY_SHARE
from mirage.cache.index.scope import command_key
from mirage.concurrency.limiter import FirstDone
from mirage.context.session_context import CommandKey, current_caller
from mirage.io.memory import memory_room
from mirage.types import (
    FileChangeKind,
    JsonValue,
    ReadPolicy,
    ReadSpec,
)
from mirage.utils.path import parent

K = TypeVar("K", bound=Hashable)
V = TypeVar("V")

# The longest what a command was answered serves the rest of it. What is made
# of an answer is kept for the mount's bound from when it lands, so this is
# the most an answer kept earlier adds to that.
_ANSWER_SECONDS = 30


class ResponseCache(Generic[K, V]):
    """Answers a client keeps of its own service, under its mount's read
    policy.

    A store's search results and a database's names never pass the
    dispatcher's cache stage, so the stage can neither bound nor drop
    them. They are kept here instead, where the mount reaches them:
    ``govern`` keeps an answer no longer than the mount's read policy lets
    it serve one unchecked, which is not at all under ``fresh`` (an answer
    carries no token to check) and within the bound under ``bounded``; and
    the mount clears them with its own caches after a write that went past
    the dispatcher (``BackendClient.forget``).

    Args:
        ttl (float | None): seconds an answer is kept, before any mount
            governs it; None keeps it until cleared, 0 keeps nothing.
    """

    # The most seconds an answer is kept, however long a mount lets it.
    longest: float = math.inf

    def __init__(self, ttl: float | None = None) -> None:
        self._ttl = ttl
        self._answers: dict[K, tuple[float | None, V]] = {}
        self._generation = 0

    def govern(self, read: ReadSpec) -> None:
        """Keep answers no longer than a mount's read policy allows. A
        client governed by several mounts (other workspaces, CLI
        installs) keeps the strictest.

        Args:
            read (ReadSpec): the mount's read policy.
        """
        bound = (
            0
            if read.policy is ReadPolicy.FRESH
            else min(read.ttl, self.longest)
        )
        if self._ttl is None or bound < self._ttl:
            self._ttl = bound
            # Kept under the looser bound, an answer would outlive this one.
            self.clear()

    async def get(self, key: K, fetch: Callable[[], Awaitable[V]]) -> V:
        """The kept answer for ``key``, else ``fetch``'s, kept.

        An answer is kept for the bound from when it arrives, as the file
        cache keeps a read from when it lands, so a fetch slower than the
        bound is not expired as it arrives.

        Args:
            key (K): the question.
            fetch (Callable[[], Awaitable[V]]): asks the service.
        """
        if self._ttl is not None and self._ttl <= 0:
            return await fetch()
        kept = self._kept(key)
        if kept is not None:
            return kept[1]
        generation = self._generation
        value = await fetch()
        # A clear while the service answered may be for the very write
        # this answer predates, so it is handed back but not kept.
        if generation == self._generation:
            self._keep(key, value)
        return value

    def _kept(self, key: K) -> tuple[float | None, V] | None:
        kept = self._answers.get(key)
        if kept is not None and (
            kept[0] is None or time.monotonic() < kept[0]
        ):
            return kept
        return None

    def _keep(self, key: K, value: V) -> None:
        expires = None if self._ttl is None else time.monotonic() + self._ttl
        self._answers[key] = (expires, value)

    def clear(self) -> None:
        """Drop every kept answer, and any answer still on its way."""
        self._generation += 1
        self._answers.clear()

    def changed(self, path: str | None, kind: FileChangeKind) -> None:
        """Drop what a change on the mount made untrue, as its caches drop
        theirs; nothing by default, since a write past the dispatcher
        clears these answers whole.

        Args:
            path (str | None): what changed, below the mount; None for a
                change that names no path.
            kind (FileChangeKind): how it changed.
        """
        return None


class _Held:
    """What is kept for one command."""

    def __init__(self) -> None:
        # Oldest first: when each expires, and the answer.
        self.answers: dict[str, tuple[float | None, bytes]] = {}
        # Those a read has had since they were kept, oldest first.
        self.served: dict[str, None] = {}
        self.size = 0

    def drop(self, key: str) -> None:
        """Let one answer go.

        Args:
            key (str): the question.
        """
        kept = self.answers.pop(key, None)
        self.served.pop(key, None)
        if kept is not None:
            self.size -= len(kept[1])

    def shrink(self, most: int) -> None:
        """Let answers go until the rest hold ``most`` bytes: those a read
        has had first, then the oldest.

        Args:
            most (int): the most bytes to keep.
        """
        while self.size > most:
            self.drop(next(iter(self.served or self.answers)))


class CommandCache(ResponseCache[str, bytes]):
    """Answers kept for the one command that fetched them, for
    ``_ANSWER_SECONDS`` at most, and let go once its output is drained
    (``CommandKey``).

    Register it with the client (``BackendClient.caches``), so a ``fresh``
    mount keeps nothing and every drop of its mount's own caches clears
    it, answers still on their way included.

    Args:
        max_items (int): the most answers kept for a command.
        max_bytes (int): the most they hold together, a ``MEMORY_SHARE`` of
            what the workspace's ``max_memory`` leaves at most.
    """

    longest = _ANSWER_SECONDS

    def __init__(self, max_items: int, max_bytes: int) -> None:
        super().__init__()
        self._max_items = max_items
        self._max_bytes = max_bytes
        self._held: WeakKeyDictionary[CommandKey, _Held] = WeakKeyDictionary()

    def clear(self) -> None:
        super().clear()
        self._held.clear()

    def changed(self, path: str | None, kind: FileChangeKind) -> None:
        self.clear()

    def _most(self) -> int:
        """The most bytes kept for a command, by the memory left now."""
        room = memory_room()
        if room is None:
            return self._max_bytes
        return min(self._max_bytes, room // MEMORY_SHARE)

    def _of_command(self) -> _Held | None:
        """What is kept for the running command, None where nothing is.
        Memory may have run low since, so it is held to the limit again."""
        command = command_key()
        held = None if command is None else self._held.get(command)
        if held is not None:
            held.shrink(self._most())
        return held

    def _yields(self, held: _Held) -> str | None:
        """The answer that makes room for a newer one, the oldest; None
        where the newer is not kept.

        Args:
            held (_Held): what is kept for the command.
        """
        return next(iter(held.answers), None)

    def _kept(self, key: str) -> tuple[float | None, bytes] | None:
        held = self._of_command()
        kept = None if held is None else held.answers.get(key)
        if kept is None or (
            kept[0] is not None and time.monotonic() >= kept[0]
        ):
            return None
        return kept

    def _keep(self, key: str, value: bytes) -> None:
        command = command_key()
        if command is None or self._ttl == 0:
            return
        held = self._held.get(command)
        if held is None:
            held = self._held[command] = _Held()
        held.drop(key)
        most = self._most()
        held.shrink(most)
        while len(value) <= most:
            if (
                len(held.answers) < self._max_items
                and held.size + len(value) <= most
            ):
                expires = (
                    None if self._ttl is None else time.monotonic() + self._ttl
                )
                held.answers[key] = (expires, value)
                held.size += len(value)
                return
            oldest = self._yields(held)
            if oldest is None:
                return
            held.drop(oldest)


class ListingBodies(CommandCache):
    """Files already rendered to size a listing, for the reads of the
    command that listed them.

    They hold as many bytes together as a read-ahead does, and as many
    files as a walk's window. A file that does not fit takes the place of
    those a read has had, so a walk that reads as it lists never fills
    them.
    """

    def __init__(self) -> None:
        super().__init__(max_items=4096, max_bytes=1 << 20)

    def _yields(self, held: _Held) -> str | None:
        return next(iter(held.served), None)

    def collector(self) -> Callable[[str, bytes], None]:
        """Capture the generation before fetching a listing."""
        generation = self._generation

        def keep(key: str, body: bytes) -> None:
            if generation == self._generation:
                self._keep(key, body)

        return keep

    def has(self, key: str) -> bool:
        """Check membership without attributing bytes to a read.

        Args:
            key (str): the file's identity within this mount.
        """
        return self._kept(key) is not None

    def find(self, key: str) -> bytes | None:
        """Read a body from this command's listing, if still trusted.

        Args:
            key (str): The file's identity within this mount.
        """
        read = current_caller().listing_read
        held = self._of_command()
        kept = self._kept(key)
        if held is None or kept is None or (read is not None and read.direct):
            return None
        held.served[key] = None
        if read is not None:
            read.reused = True
        return kept[1]


class CommandAnswers(CommandCache):
    """What the running command has already asked its service, so it asks
    each question once: a search and the listing after it, or a listing
    and the reads of its files, often send the same request. One asked
    again before its answer is back waits for that answer.

    Only a client a mount governs keeps any, so an account CLI's own asks
    every time. A call that wants what the service holds now
    (``ListingRead.direct``: a poll, a stat that checks a listing) asks
    too, and its answer takes the place of the one kept.
    """

    def __init__(self) -> None:
        super().__init__(max_items=4096, max_bytes=8 << 20)
        # The questions whose answers are on their way.
        self._asked: dict[tuple[CommandKey, str], asyncio.Future[str]] = {}

    def clear(self) -> None:
        super().clear()
        self._asked.clear()

    async def ask(
        self,
        question: JsonValue,
        send: Callable[[Literal["json", "text"]], Awaitable[Any]],
        check: Callable[[Any], Any] = lambda answer: None,
    ) -> Any:
        """The JSON answer to a question that changes nothing. One that does
        not parse, or that ``check`` refuses, is not kept, so the question
        may be asked again.

        Args:
            question (JsonValue): all the answer depends on: the endpoint
                and its parameters.
            send (Callable[[Literal["json", "text"]], Awaitable[Any]]):
                sends the request and reads its answer decoded or as text
                (``api_request``'s ``read``).
            check (Callable[[Any], Any]): raises for an answer that
                reports a failure in its body.
        """
        command = command_key()
        if not self._ttl or command is None:
            answer = await send("json")
            check(answer)
            return answer
        key = json.dumps(question, sort_keys=True)
        read = current_caller().listing_read
        if read is not None and read.direct:
            held = self._of_command()
            if held is not None:
                held.drop(key)
        else:
            while True:
                kept = self._kept(key)
                if kept is not None:
                    return _decoded(kept[1])
                asked = self._asked.get((command, key))
                if asked is None:
                    break
                await FirstDone((asked,))
                # One whose caller was stopped answers nobody.
                if not asked.cancelled():
                    return _decoded(asked.result())
        mine = asyncio.get_running_loop().create_future()
        self._asked[command, key] = mine
        try:
            text: str = await send("text")
            answer = _decoded(text)
            check(answer)
        except Exception as exc:
            mine.set_exception(exc)
            # Seen, so a failure nobody waited for is not logged.
            mine.exception()
            raise
        except BaseException:
            mine.cancel()
            raise
        else:
            mine.set_result(text)
            # A change or a newer ask since then is not to be undone.
            if self._asked.get((command, key)) is mine:
                self._keep(key, text.encode())
            return answer
        finally:
            if self._asked.get((command, key)) is mine:
                del self._asked[command, key]

    async def change(self, send: Callable[[], Awaitable[Any]]) -> Any:
        """The answer to a request that may change what the service holds,
        after which nothing it answered before still stands.

        Args:
            send (Callable[[], Awaitable[Any]]): sends the request.
        """
        try:
            return await send()
        finally:
            self.clear()


def _decoded(text: str | bytes) -> Any:
    """What a JSON answer says, None for an empty one.

    Args:
        text (str | bytes): the answer's body, UTF-8 where it was kept.
    """
    return json.loads(text) if text else None


# The most folders kept for a command.
_MAX_FOLDERS = 4096


class _Found:
    """Where one command found a folder or nothing, and when, oldest first."""

    def __init__(self) -> None:
        self.folders: dict[str, float] = {}
        self.absent: dict[str, float] = {}
        # Folders the command made, until that is reported (``changed``).
        self.made: set[str] = set()


class FoundPaths(ResponseCache[str, bool]):
    """Where the running command found a folder on a store of keys, and
    where it just found nothing.

    Such a store holds no folders, so one look costs two requests (the
    key, then the keys below it), and a copy or a ``mkdir`` looks at one
    path, and at the folders above it, at several steps. A file is asked
    about every time, since its row is the answer. Paths are spelled
    below the mount, without slashes around them.
    """

    longest = _ANSWER_SECONDS

    def __init__(self) -> None:
        super().__init__()
        self._found: WeakKeyDictionary[CommandKey, _Found] = (
            WeakKeyDictionary()
        )

    def clear(self) -> None:
        super().clear()
        self._found.clear()

    def collector(self) -> Callable[[str, bool], None]:
        """Keeps what is at a path, as the store answers or as the command
        makes it: True for a folder, whose own name is no file, False for
        nothing. Taken before the store is asked, so an answer a change
        overtook is dropped.
        """
        generation = self._generation

        def keep(path: str, folder: bool) -> None:
            if generation == self._generation:
                self._note(path, folder)

        return keep

    def _note(self, path: str, folder: bool) -> None:
        command = command_key()
        if command is None or not self._ttl:
            return
        found = self._found.setdefault(command, _Found())
        now = time.monotonic()
        found.folders.pop(path, None)
        found.absent.pop(path, None)
        if folder:
            found.folders[path] = now
            if len(found.folders) > _MAX_FOLDERS:
                del found.folders[next(iter(found.folders))]
            return
        while found.absent:
            oldest = next(iter(found.absent))
            if now - found.absent[oldest] < LISTING_TRUST_WINDOW:
                break
            del found.absent[oldest]
        found.absent[path] = now

    def look(self, path: str) -> bool | None:
        """What is at ``path``, where the command looked within the window
        a fetch still counts as current in: True for a folder, False for
        nothing, None to ask the store.

        Args:
            path (str): the path.
        """
        command = command_key()
        found = None if command is None else self._found.get(command)
        read = current_caller().listing_read
        if found is None or (read is not None and read.direct):
            return None
        since = time.monotonic() - min(LISTING_TRUST_WINDOW, self._ttl or 0)
        if found.folders.get(path, since) > since:
            return True
        return False if found.absent.get(path, since) > since else None

    def folder(self, path: str) -> bool:
        """Whether the command knows ``path`` for a folder, having found or
        made it.

        Args:
            path (str): the path.
        """
        command = command_key()
        found = None if command is None else self._found.get(command)
        at = None if found is None else found.folders.get(path)
        return at is not None and time.monotonic() - at < (self._ttl or 0)

    def made(self, path: str) -> None:
        """Say that the command made a folder at ``path``, which is reported
        next, as a file written there would be.

        Args:
            path (str): the path.
        """
        command = command_key()
        found = None if command is None else self._found.get(command)
        if found is not None:
            found.made.add(path)

    def changed(self, path: str | None, kind: FileChangeKind) -> None:
        # What other commands found may be what this change took.
        command = command_key()
        found = None if command is None else self._found.get(command)
        self.clear()
        if command is None or found is None or not path:
            return
        made = kind in (FileChangeKind.CREATE, FileChangeKind.UPDATE)
        above = [path]
        while above[-1]:
            above.append(parent("/" + above[-1]).strip("/"))
        below = path + "/"
        if path in found.made:
            found.made.remove(path)
        else:
            found.folders.pop(path, None)
        # A path written makes the folders above it, and unmakes none.
        for known in (
            (found.absent,) if made else (found.absent, found.folders)
        ):
            for at in [
                at for at in known if at in above or at.startswith(below)
            ]:
                del known[at]
        self._found[command] = found
