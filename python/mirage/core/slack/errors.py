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
from mirage.core.slack.types import SlackResponse


class SlackApiError(ApiError):
    """A Slack call that failed: an ``ok: false`` payload, or a status
    that carried none.

    Args:
        message (str): the failure, in Slack's words where it gave any.
        status (int | None): the HTTP status, None for an ``ok: false``
            payload.
        slack_error (str): Slack's ``error`` code (``not_in_channel``),
            '' when the reply carried none.
        payload (dict | None): the response for ``slack api``.
    """

    def __init__(
        self,
        message: str,
        status: int | None = None,
        slack_error: str = "",
        payload: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message, status)
        self.slack_error = slack_error
        self.payload = payload


def format_slack_error_message(method: str, data: SlackResponse) -> str:
    err = data.get("error", "unknown_error")
    base = f"Slack API error ({method}): {err}"
    if err != "missing_scope":
        return base
    needed = data.get("needed") or ""
    if not needed:
        return base
    provided = data.get("provided") or "(none)"
    return f"{base} (needed: {needed}; provided: {provided})"
