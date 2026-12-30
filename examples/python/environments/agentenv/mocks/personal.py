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
from collections.abc import Awaitable, Callable
from urllib.parse import unquote

from mocks.errors import Refused, ToolRefusal

logger = logging.getLogger(__name__)

# The one read Calendar takes as a POST.
FREEBUSY = "/calendar/v3/freeBusy"
READ_ONLY = json.dumps(
    {"error": {"code": 403, "message": "not supported here"}}
)


def reader(headers: list[tuple[str, str]]) -> str:
    """Who a request's token names, empty for no one.

    Args:
        headers (list[tuple[str, str]]): the request's headers.
    """
    auth = next((v for k, v in headers if k.lower() == "authorization"), "")
    return auth.partition(":")[2]


async def signed_in(
    admit: Callable[[str], Awaitable[None]], headers: list[tuple[str, str]]
) -> str:
    """Who a request's token names, let in.

    Args:
        admit (Callable[[str], Awaitable[None]]): lets a person in, raising
            ``ToolRefusal`` for someone with no account.
        headers (list[tuple[str, str]]): the request's headers.

    Raises:
        Refused: it names no one with an account.
    """
    user = reader(headers)
    try:
        await admit(user)
    except ToolRefusal as exc:
        logger.debug("no account for a request (%s)", exc)
        raise Refused(401, json.dumps({"error": {"code": 401}})) from exc
    return user


class OwnReads:
    """What Gmail's or Calendar's proxy lets through: a sign-in, and a read
    of what the caller may see. What the CLI writes goes to the gateway
    before this (``GoogleWrites``).

    Args:
        api (str): what the paths of its API start with.
        admit (Callable[[str], Awaitable[None]]): lets a person in, raising
            ``ToolRefusal`` for someone with no account.
    """

    def __init__(
        self, api: str, admit: Callable[[str], Awaitable[None]]
    ) -> None:
        self.api = api
        self.admit = admit

    async def __call__(
        self,
        method: str,
        path: str,
        headers: list[tuple[str, str]],
        query: str = "",
    ) -> list[tuple[str, str]]:
        """The headers a read goes on with.

        Args:
            method (str): the request's method.
            path (str): its path.
            headers (list[tuple[str, str]]): its headers.
            query (str): unused.

        Raises:
            Refused: it is no read, or its token names no one.
        """
        if (method, path) == ("POST", "/token"):
            return headers
        reads = method == "GET" or (method, path) == ("POST", FREEBUSY)
        inside = path.startswith(self.api) and ".." not in unquote(path)
        if not reads or not inside:
            raise Refused(403, READ_ONLY)
        await signed_in(self.admit, headers)
        return headers
