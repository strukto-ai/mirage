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

import json
import logging
import re
from abc import abstractmethod
from collections.abc import Awaitable, Callable
from typing import Any
from urllib.parse import parse_qsl, unquote

import httpx
from mocks.errors import Refused, ToolRefusal
from mocks.gateway import CallTool
from mocks.personal import signed_in

logger = logging.getLogger(__name__)

# What any Google API takes in a query and no write turns on.
SYSTEM = frozenset({"alt", "fields", "key", "prettyPrint", "quotaUser"})
Row = dict[str, Any]


class Write:
    """One write as it came.

    Args:
        user (str): the address its token names.
        path (str): its path, as the request spells it.
        parts (dict[str, str]): what the path names, decoded.
        query (dict[str, str]): its query, but for ``SYSTEM``.
        body (bytes): its body.
    """

    def __init__(
        self,
        user: str,
        path: str,
        parts: dict[str, str],
        query: dict[str, str],
        body: bytes,
    ) -> None:
        self.user = user
        self.path = path
        self.parts = parts
        self.query = query
        self.body = body

    def sent(self) -> Row:
        """The body, an empty one for none.

        Raises:
            Refused: it is no JSON object.
        """
        try:
            read = json.loads(self.body) if self.body.strip() else {}
        except ValueError as exc:
            raise bad(f"the body is no JSON: {exc}") from exc
        if not isinstance(read, dict):
            raise bad("the body is no JSON object")
        return read


# Makes a write, for its answer, None for a write that answers nothing.
Handler = Callable[[Write], Awaitable[Row | None]]


class GoogleWrites:
    """The ``gws`` CLI's writes to one of Google's APIs, each made with the
    benchmark's tool that does it, at the gateway and as the person whose
    email the token names.

    Args:
        admit (Callable[[str], Awaitable[None]]): lets a person in, raising
            ``ToolRefusal`` for someone with no account.
        call (CallTool): the gateway's tools.
        mock (httpx.AsyncClient): the mock.
    """

    def __init__(
        self,
        admit: Callable[[str], Awaitable[None]],
        call: CallTool,
        mock: httpx.AsyncClient,
    ) -> None:
        self.admit = admit
        self.call = call
        self.mock = mock
        self.handlers = [
            (verb, re.compile(path), handler)
            for verb, path, handler in self.routes()
        ]

    @abstractmethod
    def routes(self) -> list[tuple[str, str, Handler]]:
        """Each write there is a tool for: its method, its path and what
        makes it."""

    async def __call__(
        self,
        method: str,
        path: str,
        headers: list[tuple[str, str]],
        query: str,
        body: bytes,
    ) -> httpx.Response | None:
        """The answer to a write, None for a request that is not one a tool
        does.

        Args:
            method (str): the request's method.
            path (str): its path.
            headers (list[tuple[str, str]]): its headers.
            query (str): its query string.
            body (bytes): its body.

        Raises:
            Refused: its token names no one, or it asks for what the tool
                can't do.
        """
        for verb, pattern, handler in self.handlers:
            found = pattern.fullmatch(path) if verb == method else None
            if found is None:
                continue
            user = await signed_in(self.admit, headers)
            parts = {k: unquote(v) for k, v in found.groupdict().items()}
            asked = {
                k: v for k, v in parse_qsl(query, True) if k not in SYSTEM
            }
            try:
                row = await handler(Write(user, path, parts, asked, body))
            except ToolRefusal as exc:
                return refused(exc)
            if row is None:
                return httpx.Response(204)
            return httpx.Response(200, json=row)
        return None

    async def read(self, user: str, path: str) -> httpx.Response:
        """What the API answers someone's read.

        Args:
            user (str): who reads.
            path (str): what they read.
        """
        return await self.mock.get(
            path, headers={"authorization": f"Bearer default:{user}"}
        )

    async def shown(self, user: str, path: str, made: Row) -> Row:
        """What a write made as the API answers it, which the tools don't.
        The write is made, so one that can't be read is as the tool
        answered it.

        Args:
            user (str): who made it.
            path (str): where it is.
            made (Row): the tool's answer.
        """
        try:
            answer = await self.read(user, path)
        except httpx.HTTPError as exc:
            logger.debug("%s was written and not read back (%s)", path, exc)
            return made
        return answer.json() if answer.is_success else made


def bad(said: str) -> Refused:
    """A refusal of a request no tool can carry out as it is.

    Args:
        said (str): why.
    """
    error = {"code": 400, "message": said}
    return Refused(400, json.dumps({"error": error}))


def known(given: Row, *names: str) -> Row:
    """What a request gives, when all of it has a place in the tool's call.

    Args:
        given (Row): the body, a part of it or the query.
        *names (str): the fields there is a place for.

    Raises:
        Refused: it gives another.
    """
    if not isinstance(given, dict):
        raise bad(f"no JSON object: {given!r}")
    unknown = sorted(given.keys() - {*names})
    if unknown:
        raise bad(f"not supported here: {', '.join(unknown)}")
    return given


def refused(exc: ToolRefusal) -> httpx.Response:
    """A tool's refusal as Google answers it.

    Args:
        exc (ToolRefusal): the refusal.
    """
    try:
        said = json.loads(str(exc))
        code = int(said["error"]["code"])
    except (ValueError, TypeError, KeyError):
        # The gateway's own, as for a tool the role is locked out of.
        code, said = 403, {"error": {"code": 403, "message": str(exc)}}
    return httpx.Response(code, json=said)
