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

from mirage.accessor.outlook import OutlookAccessor, OutlookConfig
from tests.fixtures.kit_fake import KitRun

# The routes a mailbox read reaches, as the fake declares them.
FOLDERS = "/me/mailFolders"
CHILD_FOLDERS = "/me/mailFolders/:folder/childFolders"
MESSAGES = "/me/mailFolders/:folder/messages"
MESSAGE = "/me/messages/:message"
ATTACHMENTS = "/me/messages/:message/attachments"
ATTACHMENT_VALUE = "/me/messages/:message/attachments/:attachment/$value"

# The ids integ/fixtures/outlook/v1.json gives the folders the tests list.
INBOX = "AAMkFolder-Inbox=="
PROJECTS = "AAMkFolder-Projects=="
ARCHIVE = "AAMkFolder-Archive=="


class OutlookMailbox:
    """One mailbox on the integ Microsoft Graph mail fake, seeded with a
    fixture under ``integ/fixtures/outlook/``.

    The fake keeps one mailbox per access token, so each mailbox sends a
    token of its own.

    Args:
        origin (str): the fake's origin.
    """

    def __init__(self, origin: str) -> None:
        self.token = uuid.uuid4().hex
        self.run = KitRun(origin, {"Authorization": f"Bearer {self.token}"})

    async def reset(self, fixture: str = "v1") -> None:
        """Start the mailbox afresh from ``fixture``.

        Args:
            fixture (str): the fixture's name under integ/fixtures/outlook/.
        """
        await self.run.call(
            "POST",
            "/reset",
            json={"tenants": [self.token], "fixture": fixture},
        )

    def config(self, **fields: Any) -> OutlookConfig:
        """A mount config for the mailbox.

        Args:
            **fields (Any): config fields to set or replace.
        """
        given: dict[str, Any] = {
            "access_token": self.token,
            "graph_base_url": self.run.url,
        }
        return OutlookConfig(**{**given, **fields})

    def accessor(self, capped: bool = True, **fields: Any) -> OutlookAccessor:
        """An accessor on the mailbox.

        Args:
            capped (bool): whether its listings keep each message's text.
            **fields (Any): config fields to set or replace.
        """
        return OutlookAccessor(self.config(**fields), lambda: capped)

    async def routes(self) -> list[str]:
        """The route of each request made since recording started, as
        ``METHOD route``."""
        listed = await self.run.call("GET", "/_kit/requests")
        return [f"{r['method']} {r['route']}" for r in listed["requests"]]
