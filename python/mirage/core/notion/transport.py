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

from collections.abc import Mapping
from functools import partial
from typing import Any

import aiohttp

from mirage.core.api.client import (
    ReadMode,
    RetryPolicy,
    SessionPool,
    api_request,
    merge_headers,
)
from mirage.core.api.errors import ApiError, error_body, header_secrets
from mirage.core.api.responses import CommandAnswers
from mirage.core.notion.config import NotionConfig
from mirage.core.notion.constants import API_VERSION
from mirage.secrets.summary import mask_values
from mirage.types import JsonValue
from mirage.vfs.secrets import reveal_secret

_RATE_LIMIT_RETRY = RetryPolicy(
    statuses=frozenset({429, 529}), max_retries=3, max_backoff=float("inf")
)


class NotionAPIError(ApiError):
    """A Notion call that failed, with Notion's error ``code``."""

    def __init__(
        self,
        message: str,
        *,
        status: int | None = None,
        code: str | None = None,
    ) -> None:
        super().__init__(message, status)
        self.code = code


def _error_of(
    resp: aiohttp.ClientResponse, body: str, *, secrets: tuple[str, ...]
) -> Exception:
    payload = error_body(body)
    message = payload.get("message")
    code = payload.get("code")
    return NotionAPIError(
        mask_values(message, secrets)
        if isinstance(message, str) and message
        else f"Notion API error: HTTP {resp.status}",
        status=resp.status,
        code=mask_values(code, secrets) if isinstance(code, str) else None,
    )


class HttpNotionTransport:
    """Send requests and cache command-scoped answers for one Notion account."""

    def __init__(self, config: NotionConfig, pool: SessionPool) -> None:
        self.config = config
        self.pool = pool
        self.answers = CommandAnswers()

    async def request(
        self,
        method: str,
        path: str,
        body: JsonValue = None,
        extra_headers: Mapping[str, str] | None = None,
        params: dict[str, Any] | None = None,
        form: aiohttp.FormData | None = None,
    ) -> dict[str, Any]:
        """One Notion call: every verb and ``ntn api`` send through it.

        GET and DELETE carry no body; the only route DELETE exists on is
        /v1/blocks/{id}, whose whole payload is the id in the path. `body or
        {}` would rewrite an empty list or a zero into an object, and `ntn
        api` can be handed any JSON value and sends it verbatim, so only a
        genuinely absent body becomes `{}`. A multipart body replaces the JSON
        one, and its boundary sets its own content type.

        Args:
            method (str): the HTTP method.
            path (str): the API path under the base URL.
            body (JsonValue): the JSON body; GET and DELETE send none.
            extra_headers (Mapping[str, str] | None): per-request headers,
                which `ntn api` collects from its `Header:Value` inputs,
                applied last so a caller can override a default, as the real
                CLI does.
            params (dict[str, Any] | None): query parameters.
            form (aiohttp.FormData | None): a multipart body sent in place of
                the JSON one.
        """
        key = reveal_secret(self.config.api_key)
        headers = {
            "Authorization": f"Bearer {key}",
            "Notion-Version": self.config.api_version or API_VERSION,
            **({"Content-Type": "application/json"} if form is None else {}),
        }
        headers = merge_headers(headers, extra_headers)
        json_body: JsonValue = None
        if form is None and method not in ("GET", "DELETE"):
            json_body = body if body is not None else {}

        async def send(read: ReadMode) -> Any:
            return await api_request(
                method,
                f"{self.config.base_url}{path}",
                error_of=partial(
                    _error_of,
                    secrets=(key, *header_secrets(extra_headers or {})),
                ),
                retry=_RATE_LIMIT_RETRY,
                headers=headers,
                params=params,
                json_body=json_body,
                data=form,
                read=read,
                session=self.pool,
            )

        # A search and a data source's query are reads sent as a POST.
        asks = method == "GET" or (
            method == "POST" and (path == "/search" or path.endswith("/query"))
        )
        # Overrides can select another account or version. Keep credentials
        # out of the cache key and leave the default answer intact.
        if not asks:
            data = await self.answers.change(partial(send, "json"))
        elif extra_headers or form is not None:
            data = await send("json")
        else:
            data = await self.answers.ask(
                [method, path, params, json_body], send
            )
        return {} if data is None else data


def complete_page(page: dict[str, Any]) -> dict[str, Any]:
    """Refuse a list response Notion marked incomplete.

    Args:
        page (dict[str, Any]): one list response.

    Returns:
        dict[str, Any]: the same response, when it is complete.

    Raises:
        NotionAPIError: when ``request_status`` says the rows stop short.
    """
    status = page.get("request_status")
    if isinstance(status, dict) and status.get("type") == "incomplete":
        reason = status.get("incomplete_reason")
        if not isinstance(reason, str):
            reason = "unknown"
        raise NotionAPIError(f"Notion query incomplete: {reason}", code=reason)
    return page
