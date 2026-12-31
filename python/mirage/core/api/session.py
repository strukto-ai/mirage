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

import aiohttp

from mirage.bridge.sync import BLOCKED, soon
from mirage.concurrency.limiter import on_loop
from mirage.core.api.constants import DEFAULT_TIMEOUT
from mirage.core.api.timeout import stall_timeout


class SessionPool:
    """One lazily created keep-alive session, recreated after close.

    A session per request is a TCP connect per request, and the closing
    side parks each socket in TIME_WAIT, which exhausts the ephemeral
    port range under load. Whatever object a backend already threads
    into every call owns one of these instead: ``TokenManager`` for the
    OAuth backends, ``SessionClient`` for the rest.

    Args:
        timeout (float): seconds a request on the session may go without
            progress (``stall_timeout``).
        retry_connection (bool): allow aiohttp's automatic replay after
            a connection failure, independently of the API retry policy.
    """

    def __init__(
        self,
        timeout: float = DEFAULT_TIMEOUT,
        *,
        retry_connection: bool = True,
    ) -> None:
        self._timeout = stall_timeout(timeout)
        self._retry_connection = retry_connection
        self._session: aiohttp.ClientSession | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._holders = 1

    def share(self) -> "SessionPool":
        """Count one more holder; the last one's ``close`` drains."""
        self._holders += 1
        return self

    def get(self) -> aiohttp.ClientSession:
        """The shared session, created on first use.

        A session is bound to the loop it was created on, so an owner
        that outlives one ``asyncio.run`` and is asked again under the
        next gets a fresh session. The superseded one is handed to its
        own loop to close when that loop still runs, and dropped when
        that loop is gone, because its transports died with it.

        Returns:
            aiohttp.ClientSession: one keep-alive pool for every call
            routed through this owner; recreated if it was closed or its
            loop was replaced.
        """
        loop = asyncio.get_running_loop()
        stale = self._session
        if stale is not None and (stale.closed or self._loop is not loop):
            if (
                not stale.closed
                and self._loop is not None
                and not self._loop.is_closed()
            ):
                soon(self._loop, stale.close())
            self._session = None
        if self._session is None:
            self._session = aiohttp.ClientSession(timeout=self._timeout)
            # aiohttp exposes no public switch for its automatic replay
            # after disconnect, which can repeat an already committed write.
            self._session._retry_connection = self._retry_connection
            self._loop = loop
        return self._session

    async def close(self) -> None:
        """Release one holder, draining the pool on the last. Idempotent
        for a sole holder, and safe before first use."""
        if self._holders > 1:
            self._holders -= 1
            return
        session, self._session = self._session, None
        loop, self._loop = self._loop, None
        if session is None or session.closed:
            return
        if loop is None or loop.is_closed():
            await session.close()
        elif loop in BLOCKED or not loop.is_running():
            soon(loop, session.close())
        else:
            await on_loop(session.close(), loop)


SessionArg = aiohttp.ClientSession | SessionPool | None


def resolve_session(
    session: SessionArg, timeout: float = DEFAULT_TIMEOUT
) -> tuple[aiohttp.ClientSession, bool]:
    """The live session for one request, plus whether the caller owns it.

    Callers thread the inert ``SessionPool`` and the session materializes
    here, at the moment a request actually sends. Threading a live
    session instead would open one wherever the kwargs are built, which
    is exactly where a mocked request function never gets to close it.

    Args:
        session (SessionArg): a pool to draw from, a live session to
            borrow, or None to own one for this request.
        timeout (float): seconds a request on an owned session may go
            without progress; a pooled or borrowed one already carries
            its own.

    Returns:
        tuple[aiohttp.ClientSession, bool]: the session to send on, and
        True when the caller must close it afterwards.
    """
    if isinstance(session, SessionPool):
        return session.get(), False
    if session is not None:
        return session, False
    return aiohttp.ClientSession(timeout=stall_timeout(timeout)), True
