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

from collections.abc import AsyncIterator, Iterator
from contextlib import contextmanager
from contextvars import ContextVar
from typing import Any, TypeVar, cast

T = TypeVar("T")
S = TypeVar("S")
# Set in a coroutine run for a caller: what runs there is the workspace's
# own code, on whichever loop and thread serve the call, and the caller's
# only once it returns. False while the workspace runs an iterator the
# caller handed it, which is the caller's own code (``callers_own``), and
# None where nothing said.
SERVING: ContextVar[bool | None] = ContextVar("mirage_serving", default=None)


@contextmanager
def serving(marked: bool = True) -> Iterator[None]:
    """Mark the code run inside as the workspace serving a call, so the
    patched ``open``/``os`` functions send its own calls to the host.

    A synchronous caller's call is marked where the bridge runs it; an
    async caller awaits the workspace on a loop of its own, so the
    workspace marks those calls where it takes them. Either way a lookup
    made on the way (a tracer resolving a source file) never goes back
    into the workspace to wait on a lock the call holds.

    Args:
        marked (bool): False runs it as the caller's own code instead.
    """
    token = SERVING.set(marked)
    try:
        yield
    finally:
        SERVING.reset(token)


class _CallersOwn(AsyncIterator[T]):
    def __init__(self, source: AsyncIterator[T]) -> None:
        self._source = source

    def __aiter__(self) -> AsyncIterator[T]:
        if hasattr(self._source, "__anext__"):
            return self
        with serving(False):
            return _CallersOwn(self._source.__aiter__())

    async def __anext__(self) -> T:
        with serving(False):
            return await self._source.__anext__()

    async def aclose(self) -> None:
        close = getattr(self._source, "aclose", None)
        if close is not None:
            with serving(False):
                await close()


def callers_own(source: S) -> S:
    """``source``, an iterator a caller handed the workspace, pulled and
    closed as the caller's own code whoever pulls it: a generator that
    opens a mounted path finds the mount's file. Bytes, and an iterator the
    workspace's own code hands on, are passed as they are.

    Args:
        source (ByteSource | None): what a write or a line's stdin was given.
    """
    if SERVING.get() or not hasattr(source, "__aiter__"):
        return source
    return cast(S, _CallersOwn(cast(AsyncIterator[Any], source)))
