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

from typing import NotRequired, TypedDict, cast

from mirage.core.api.client import AskFn
from mirage.core.google.client import TokenManager, gmail_base, google_get


class GmailLabel(TypedDict):
    id: str
    name: NotRequired[str]
    type: NotRequired[str]


async def list_labels(
    token_manager: TokenManager, ask: AskFn | None = None
) -> list[GmailLabel]:
    """List all Gmail labels.

    Args:
        token_manager (TokenManager): manages OAuth2 tokens.
        ask (AskFn | None): asks for a mount's running command, once a
            question; None sends every time.

    Returns:
        list[dict]: list of label objects.
    """
    url = f"{gmail_base(token_manager)}/users/me/labels"
    data = await google_get(token_manager, url, ask=ask)
    return cast(list[GmailLabel], data.get("labels", []))
