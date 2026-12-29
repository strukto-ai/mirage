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

import logging
import os
import subprocess
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

import httpx
from constants import LOAD_SECONDS, REQUEST_SECONDS, STARTUP_SECONDS
from services import GOOGLE_KEY, MOCK_PORT

logger = logging.getLogger(__name__)

# Where the image keeps the mocks: world/typescript of the Mirage repo.
MOCKS = Path(os.environ.get("MIRAGE_MOCKS", "/mocks"))


def reset_body(tables: dict) -> dict:
    """A reset that loads ``tables`` as the mock's world.

    Args:
        tables (dict): each table's rows.
    """
    listed = {
        t: rows if isinstance(rows, list) else [rows]
        for t, rows in tables.items()
    }
    return {"world": {"tables": listed}}


class Mock:
    """Mirage's mock of one service, with the company's data in it.

    Args:
        url (str): the mock's address.
        spawned (bool): whether this env started the mock and so loads its
            data; False for a mock another env runs.
    """

    def __init__(self, url: str, spawned: bool = False) -> None:
        self.spawned = spawned
        self.http = httpx.AsyncClient(base_url=url, timeout=REQUEST_SECONDS)

    @classmethod
    @contextmanager
    def spawn(
        cls,
        service: str,
        empty: dict,
        port: int = MOCK_PORT,
        host: str = "0.0.0.0",
        via: str | None = None,
    ) -> Iterator["Mock"]:
        """Run the mock while the context lasts, open to the other
        containers, so an agent's own CLI and mount reach it too.

        Args:
            service (str): the service, as ``simworld list`` names
                it.
            empty (dict): its data before any is loaded.
            port (int): the port it listens on.
            host (str): the address it listens on.
            via (str | None): the address its callers use instead, a
                proxy in front of it; None for its own.
        """
        url = f"http://127.0.0.1:{port}"
        process = subprocess.Popen(
            [
                "node_modules/.bin/tsx",
                "src/cli.ts",
                "serve",
                service,
                "--port",
                str(port),
            ],
            cwd=MOCKS,
            env={
                **os.environ,
                "SIMWORLD_BIND_HOST": host,
                "SIMWORLD_RUN_TOKEN_PATTERN": GOOGLE_KEY,
            },
        )
        try:
            deadline = time.monotonic() + STARTUP_SECONDS
            while not cls.healthy(url):
                if process.poll() is not None or time.monotonic() > deadline:
                    raise RuntimeError(f"no {service} mock at {url}")
                time.sleep(0.2)
            if empty:
                loaded = httpx.post(
                    f"{url}/reset",
                    json=reset_body(empty),
                    timeout=LOAD_SECONDS,
                )
                loaded.raise_for_status()
            yield cls(via or url, spawned=True)
        finally:
            process.terminate()
            process.wait()

    @staticmethod
    def healthy(url: str) -> bool:
        """Whether the mock at ``url`` answers.

        Args:
            url (str): the mock's address.
        """
        try:
            return httpx.get(f"{url}/_world/health").is_success
        except httpx.TransportError as exc:
            logger.debug("no mock answered at %s yet (%s)", url, exc)
            return False

    async def load(self, fixture: dict) -> None:
        """Replace the mock's data.

        Args:
            fixture (dict): the data, in the mock's own shape.
        """
        if not self.spawned:
            raise ValueError("another env runs this mock and loads its data")
        response = await self.http.post(
            "/reset", json=reset_body(fixture), timeout=LOAD_SECONDS
        )
        response.raise_for_status()

    async def replace(self, rows: dict) -> None:
        """Replace the mock's rows of the tables ``rows`` names, and no
        others.

        Args:
            rows (dict): each table's rows.
        """
        response = await self.http.put(
            "/_world/rows", json=rows, timeout=LOAD_SECONDS
        )
        response.raise_for_status()

    async def add(self, rows: dict) -> None:
        """Add rows to the mock's tables.

        Args:
            rows (dict): each table's new rows.
        """
        response = await self.http.post("/_world/rows", json=rows)
        response.raise_for_status()

    async def rows(self, table: str, **where: str) -> list[dict]:
        """Rows of one of the mock's tables.

        Args:
            table (str): the table.
            **where (str): what the rows say, by column.
        """
        response = await self.http.get(f"/_world/rows/{table}", params=where)
        response.raise_for_status()
        return response.json()["rows"]

    async def remove(self, table: str, **where: str) -> None:
        """Delete rows of one of the mock's tables.

        Args:
            table (str): the table.
            **where (str): what the rows say, by column.
        """
        response = await self.http.delete(
            f"/_world/rows/{table}", params=where
        )
        response.raise_for_status()

    async def sign_in(self, token: str) -> None:
        """Trade a refresh token for a sign-in at the Google mock.

        Args:
            token (str): the refresh token.
        """
        response = await self.http.post(
            "/token", data={"refresh_token": token}
        )
        response.raise_for_status()

    async def run_clock(self, now: str) -> None:
        """Set the mock's clock running from ``now``.

        Args:
            now (str): the time, with its offset.
        """
        response = await self.http.post("/_world/clock", json={"now": now})
        response.raise_for_status()
