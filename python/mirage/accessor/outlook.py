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

from collections.abc import Callable

from pydantic import Field, field_validator

from mirage.accessor.base import SessionAccessor
from mirage.core.msgraph.config import MsGraphConfig, optional_text


class OutlookConfig(MsGraphConfig):
    user_id: str | None = None
    """User ID or UPN whose mailbox the mount reads, under app-only auth;
    unset reads the signed-in user's."""
    max_messages: int = Field(default=1000, ge=1)
    """How many of a folder's newest messages the mount lists and `grep`
    searches; a day directory or a glob over days lists at most this many
    of its own."""

    @field_validator("user_id")
    @classmethod
    def _v_user_id(cls, value: str | None) -> str | None:
        return optional_text(value)


class OutlookAccessor(SessionAccessor):
    def __init__(
        self,
        config: OutlookConfig,
        capped: Callable[[], bool] = lambda: True,
    ) -> None:
        """Args:
        config (OutlookConfig): the mailbox.
        capped (Callable[[], bool]): whether the mount walks under a
            ``walk_limit``, asked when a listing runs, since the mount
            settles its own once mounted; a listing then keeps each
            message's text for the search.
        """
        super().__init__(timeout=config.timeout)
        self.config = config
        self.capped = capped
