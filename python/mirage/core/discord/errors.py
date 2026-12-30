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

from typing import Any

from mirage.core.api.errors import ApiError


class DiscordApiError(ApiError):
    """A failed Discord call with its endpoint and sanitized response."""

    def __init__(
        self, endpoint: str, status: int, message: str, payload: dict[str, Any]
    ) -> None:
        super().__init__(f"Discord API error ({endpoint}): {message}", status)
        self.endpoint = endpoint
        self.discord_error = "rate_limited" if status == 429 else message
        self.payload = payload
