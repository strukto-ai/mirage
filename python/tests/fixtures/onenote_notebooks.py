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

import uuid
from typing import Any

from mirage.accessor.onenote import OneNoteAccessor, OneNoteConfig
from tests.fixtures.kit_fake import KitRun

# The routes a notebook read reaches, as the fake declares them.
NOTEBOOKS = "/me/onenote/notebooks"
NOTEBOOK_ROUTE = "/me/onenote/notebooks/:notebook"
GROUP_ROUTE = "/me/onenote/sectionGroups/:group"
PAGES = "/me/onenote/sections/:section/pages"
CONTENT = "/me/onenote/pages/:page/content"
USER_NOTEBOOKS = "/users/:user/onenote/notebooks"

# The ids integ/fixtures/onenote/v1.json gives what the tests list.
RESEARCH = "1-notebook-research"
ARCHIVE = "1-group-archive"
STANDARDS = "1-section-standards"
SCRATCH = "1-section-empty"
CONVENTIONS = "0-std-conventions!1-01"


class OneNoteNotebooks:
    """One account's notebooks on the integ Microsoft Graph OneNote fake,
    seeded with a fixture under ``integ/fixtures/onenote/``.

    The fake keeps one account per access token, so each sends a token of
    its own.

    Args:
        origin (str): the fake's origin.
    """

    def __init__(self, origin: str) -> None:
        self.token = uuid.uuid4().hex
        self.run = KitRun(origin, {"Authorization": f"Bearer {self.token}"})

    async def reset(self, fixture: str = "v1") -> None:
        """Start the account afresh from ``fixture``.

        Args:
            fixture (str): the fixture's name under integ/fixtures/onenote/.
        """
        await self.run.call(
            "POST",
            "/reset",
            json={"tenants": [self.token], "fixture": fixture},
        )

    def config(self, **fields: Any) -> OneNoteConfig:
        """A mount config for the account.

        Args:
            **fields (Any): config fields to set or replace.
        """
        given: dict[str, Any] = {
            "access_token": self.token,
            "graph_base_url": self.run.url,
        }
        return OneNoteConfig(**{**given, **fields})

    def accessor(self, **fields: Any) -> OneNoteAccessor:
        """An accessor on the account.

        Args:
            **fields (Any): config fields to set or replace.
        """
        return OneNoteAccessor(self.config(**fields))

    async def routes(self) -> list[str]:
        """The route of each request made since recording started, as
        ``METHOD route``."""
        listed = await self.run.call("GET", "/_kit/requests")
        return [f"{r['method']} {r['route']}" for r in listed["requests"]]
