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

from pydantic import field_validator

from mirage.accessor.base import SessionAccessor
from mirage.core.msgraph.config import MsGraphConfig, optional_text


class OneNoteConfig(MsGraphConfig):
    graph_base_url: str | None = None
    """Full Graph service root, version segment included, for a private
    endpoint or a test server; Microsoft serves the OneNote API only in
    the worldwide cloud. Unset uses `https://graph.microsoft.com/v1.0`."""
    user_id: str | None = None
    """User ID or UPN whose notebooks the mount reads, ones the signed-in
    user may open; unset reads the signed-in user's."""

    @field_validator("user_id")
    @classmethod
    def _v_user_id(cls, value: str | None) -> str | None:
        return optional_text(value)


class OneNoteAccessor(SessionAccessor):
    def __init__(self, config: OneNoteConfig) -> None:
        """Args:
        config (OneNoteConfig): the notebooks' owner.
        """
        super().__init__(timeout=config.timeout)
        self.config = config
