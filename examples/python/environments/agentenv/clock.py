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

import time
from datetime import datetime

import httpx
from constants import DRIFT_SECONDS, REQUEST_SECONDS


class GatewayClock:
    """The env gateway's virtual clock (``urn:agentenv:clock/v1``), read
    on each call as the gateway's MCP servers read it."""

    def __init__(self) -> None:
        self.url: str | None = None
        self.timezone: str | None = None
        self.http = httpx.AsyncClient(timeout=REQUEST_SECONDS)

    def sync(self, url: str, timezone: str | None) -> None:
        """Follow the clock at ``url``, in ``timezone``.

        Args:
            url (str): the gateway's ``/clock/time``.
            timezone (str | None): the IANA zone the env runs in.
        """
        self.url = url
        self.timezone = timezone

    async def now(self) -> str | None:
        """The gateway's time, None before ``sync``."""
        if self.url is None:
            return None
        response = await self.http.get(self.url)
        response.raise_for_status()
        return response.json()["virtual_time"]

    @staticmethod
    def mark(now: str) -> tuple[float, float]:
        """The gateway's time a workspace started at, with the monotonic
        clock's reading then.

        Args:
            now (str): the gateway's time.
        """
        return datetime.fromisoformat(now).timestamp(), time.monotonic()

    @staticmethod
    def drifted(mark: tuple[float, float], now: str) -> bool:
        """Whether a workspace started at ``mark``, its clock running at
        real speed since, reads more than a second off the gateway's, as
        a stopped, sped or moved gateway clock leaves it.

        Args:
            mark (tuple[float, float]): when the workspace started.
            now (str): the gateway's time.
        """
        started, at = mark
        shown = started + time.monotonic() - at
        offset = datetime.fromisoformat(now).timestamp() - shown
        return abs(offset) > DRIFT_SECONDS
