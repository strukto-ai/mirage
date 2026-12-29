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
import logging
from abc import abstractmethod
from contextlib import AbstractContextManager
from datetime import UTC, datetime
from typing import Any, ClassVar
from urllib.parse import unquote
from zoneinfo import ZoneInfo

import httpx
from agentenv_protocol import (
    AgentEnvEnvironment,
    DataPart,
    FilePart,
    ToolContext,
    add_data,
    extension,
    reset_data,
)
from clock import GatewayClock
from constants import ACTING_USER, CLOCK
from mcp.server.fastmcp import FastMCP
from mocks.errors import Refused
from mocks.mock import Mock
from mocks.tools import TextArguments
from parts import content
from services import key

logger = logging.getLogger(__name__)

# How often the mock's clock is checked against the gateway's.
CLOCK_SECONDS = 5.0
# What a gateway's clock read can fail with: no answer, or an answer that
# names no time.
UNREAD = (httpx.HTTPError, KeyError, ValueError)
NOT_FOUND = json.dumps({"error": {"code": 404, "message": "Not Found"}})


def wire_time(value: str | None, zone: str | None) -> str | None:
    """A moment as the server writes it: to the second, in the env's zone
    with its offset, or with Z in UTC.

    Args:
        value (str | None): the moment, in ISO 8601.
        zone (str | None): the env's IANA zone, None for UTC.
    """
    if not value:
        return value
    moment = datetime.fromisoformat(value.replace("Z", "+00:00"))
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=UTC)
    shown = moment.astimezone(ZoneInfo(zone) if zone else UTC)
    text = shown.replace(microsecond=0).isoformat()
    return (
        text.replace("+00:00", "Z")
        if shown.utcoffset().total_seconds() == 0
        else text
    )


class Service(AgentEnvEnvironment):
    """One of the company's services, on Mirage's mock of it.

    Its tools have the names and arguments of the benchmark's own server
    of that service, which the scripted events, the colleagues and the
    judges call. Each call is made as its caller.

    Args:
        mock (Mock): the running mock.
    """

    name: ClassVar[str]
    # What its API puts before a key.
    scheme: ClassVar[str] = "Bearer "

    def __init__(self, mock: Mock) -> None:
        self.mock = mock
        self.clock = GatewayClock()
        self.mark: tuple[float, float] | None = None
        self.clock_lock = asyncio.Lock()
        self.following: asyncio.Task[None] | None = None
        self.acting_user = ""

    def create_app(self) -> FastMCP:
        """The MCP server of the service's tools."""
        app = super().create_app()
        for served in app._tool_manager.list_tools():
            served.fn_metadata = TextArguments(**dict(served.fn_metadata))
        return app

    async def now(self) -> datetime:
        """The gateway's time, the host's before there is one."""
        now = await self.clock.now()
        return datetime.fromisoformat(now) if now else datetime.now(UTC)

    @classmethod
    def running(cls) -> AbstractContextManager[Mock]:
        """The service's mock, for as long as the context lasts."""
        return Mock.spawn(cls.name, cls.fixture({}))

    @staticmethod
    def parse(file: bytes) -> dict:
        """The company's data in the file it is published as.

        Args:
            file (bytes): the file.
        """
        return json.loads(file)

    @staticmethod
    @abstractmethod
    def fixture(data: dict) -> dict:
        """The company's data as the mock loads it.

        Args:
            data (dict): the data as the benchmark publishes it.
        """

    async def load(self, data: dict) -> None:
        """Replace the company's data of this service.

        Args:
            data (dict): the data as the benchmark publishes it.
        """
        await self.mock.load(self.fixture(data))

    def user(self) -> str:
        """Who a call is made as: its caller when that is a person, else
        the user the task acts for."""
        role = ToolContext.current().caller.role or ""
        return role if "@" in role else self.acting_user

    async def request(
        self,
        method: str,
        path: str,
        headers: dict[str, str] | None = None,
        **sent: Any,
    ) -> httpx.Response:
        """One request of the mock, as the caller.

        Args:
            method (str): the HTTP method.
            path (str): the path.
            headers (dict[str, str] | None): headers besides the key's.
            **sent (Any): what the request carries, as httpx takes it.

        Raises:
            Refused: the mock refused it; the message is its answer.
        """
        # An ID such as ``..`` would name what holds it, or another API.
        if {".", ".."} & {unquote(part) for part in path.split("/")}:
            raise Refused(404, NOT_FOUND)
        auth = self.scheme + key(self.name, self.user())
        response = await self.mock.http.request(
            method,
            path,
            headers={**(headers or {}), "Authorization": auth},
            **sent,
        )
        if response.is_error:
            raise Refused(response.status_code, response.text)
        return response

    async def call(
        self,
        method: str,
        path: str,
        body: dict | None = None,
        params: dict | None = None,
    ) -> Any:
        """What the mock answers one request with, as the caller.

        Args:
            method (str): the HTTP method.
            path (str): the path.
            body (dict | None): the JSON body.
            params (dict | None): query parameters.
        """
        answer = await self.request(method, path, json=body, params=params)
        return answer.json()

    async def tick(self) -> None:
        """Set the mock's clock by the gateway's when the two are apart,
        reading and writing it one at a time with ``retime``, so an older
        reading never lands after a newer one."""
        async with self.clock_lock:
            now = await self.clock.now()
            if now is None:
                return
            if self.mark is None or self.clock.drifted(self.mark, now):
                await self.mock.run_clock(now)
                self.mark = self.clock.mark(now)

    async def follow(self) -> None:
        """Keep the mock's clock on the gateway's: an agent's own CLI
        writes to the mock with no tool call to set it by."""
        while True:
            try:
                await self.tick()
            except UNREAD as exc:
                logger.debug("the clock did not move this round (%r)", exc)
            await asyncio.sleep(CLOCK_SECONDS)

    @extension(uri=ACTING_USER, description="Set the user the task acts for.")
    async def set_acting_user(self, user_email: str) -> dict:
        """Make the calls of a caller who is no one in the company as
        ``user_email``.

        Args:
            user_email (str): the user's email.
        """
        self.acting_user = user_email
        return {"ok": True, "user_email": user_email}

    @extension(uri=CLOCK, description="Follow the env gateway's clock.")
    async def sync_time(
        self, env_get_time_url: str, timezone: str | None = None
    ) -> dict:
        """Run the mock on the gateway's clock.

        Args:
            env_get_time_url (str): the gateway's ``/clock/time``.
            timezone (str | None): the IANA zone the env runs in.
        """
        self.clock.sync(env_get_time_url, timezone)
        self.mark = None
        await self.tick()
        if self.following is None or self.following.done():
            self.following = asyncio.create_task(self.follow())
        return {"ok": True}

    @add_data
    async def add(self, parts: list) -> None:
        """Load the company's data.

        Args:
            parts (list): the parts agent-env hands over.
        """
        for part in parts:
            if isinstance(part, DataPart):
                await self.load(part.data)
            elif isinstance(part, FilePart):
                await self.load(self.parse(await content(part)))
        await self.retime()

    @reset_data
    async def reset(self) -> None:
        """Forget the company's data."""
        await self.load({})
        await self.retime()

    async def retime(self) -> None:
        """Put the mock back on the gateway's clock, which a load sets
        back to the host's, before the next call can write. A gateway that
        does not answer is left to the next ``follow`` round; a mock that
        refuses the time fails the load or reset."""
        async with self.clock_lock:
            self.mark = None
            try:
                now = await self.clock.now()
            except UNREAD as exc:
                logger.debug("the gateway's clock did not answer (%r)", exc)
                return
            if now is not None:
                await self.mock.run_clock(now)
                self.mark = self.clock.mark(now)
