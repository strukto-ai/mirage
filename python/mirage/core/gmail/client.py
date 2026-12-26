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

from collections.abc import Callable, Iterable
from typing import Any

from mirage.core.api.responses import (
    CommandAnswers,
    ListingBodies,
    ResponseCache,
)
from mirage.core.gmail.api import GmailApi, GmailClient
from mirage.core.google.api_client import GoogleApiClient
from mirage.core.google.client import TokenManager
from mirage.vfs.gmail.config import GmailConfig


class GmailServiceClient(GoogleApiClient):
    config: GmailConfig

    def __init__(
        self,
        config: GmailConfig,
        token_manager: TokenManager,
        capped: Callable[[], bool] = lambda: True,
    ) -> None:
        """Args:
        config (GmailConfig): the account.
        token_manager (TokenManager): its tokens.
        capped (Callable[[], bool]): whether the mount walks under a
            ``walk_limit``, asked when a listing runs, since the mount
            settles its own once mounted; a listing then keeps each
            message's text for the search.
        """
        super().__init__(config, token_manager)
        self.capped = capped
        self.bodies = ListingBodies()
        self.answers = CommandAnswers()

    @property
    def gmail(self) -> GmailApi:
        return GmailClient(self.token_manager, self.answers.ask)

    def caches(self) -> Iterable[ResponseCache[Any, Any]]:
        return (self.bodies, self.answers)
