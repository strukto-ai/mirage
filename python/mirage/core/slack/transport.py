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
from collections.abc import AsyncGenerator, Iterator
from contextlib import contextmanager
from functools import partial
from typing import Any, TypedDict, cast
from urllib.parse import urlencode

import aiohttp

from mirage.core.api.client import (
    ReadMode,
    SessionPool,
    api_request,
    api_stream,
    status_error,
)
from mirage.core.api.errors import ApiError, error_body, mask_error
from mirage.core.api.responses import CommandAnswers
from mirage.core.slack.config import SlackConfig
from mirage.errors.fs import eacces
from mirage.secrets.summary import mask_values
from mirage.shell.bytes import lossy_text
from mirage.types import PathSpec
from mirage.utils.ranges import window_for
from mirage.vfs.secrets import reveal_secret

logger = logging.getLogger(__name__)

REFUSED_ERRORS = frozenset(
    (
        "not_in_channel",
        "channel_not_found",
        "missing_scope",
        "is_archived",
        "not_authed",
    )
)


class SlackResponse(TypedDict, total=False):
    ok: bool
    error: str
    needed: str
    provided: str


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


def _format_slack_error_message(method: str, data: SlackResponse) -> str:
    err = data.get("error", "unknown_error")
    base = f"Slack API error ({method}): {err}"
    if err != "missing_scope":
        return base
    needed = data.get("needed") or ""
    if not needed:
        return base
    provided = data.get("provided") or "(none)"
    return f"{base} (needed: {needed}; provided: {provided})"


def _error_of(
    resp: aiohttp.ClientResponse,
    text: str,
    *,
    method: str,
    secrets: tuple[str, ...],
) -> Exception:
    # Slack reports failures as ok:false payloads, usually with a 200; a
    # non-2xx that still carries one keeps Slack's own wording.
    data = mask_error(error_body(text), secrets)
    if "ok" in data:
        return SlackApiError(
            _format_slack_error_message(method, cast(SlackResponse, data)),
            resp.status,
            str(data.get("error", "unknown_error")),
            payload=data,
        )
    return SlackApiError(
        f"Slack API error ({method}): HTTP {resp.status}", resp.status
    )


def _checked(
    method: str, data: Any, *, secrets: tuple[str, ...]
) -> dict[str, Any]:
    payload = data if isinstance(data, dict) else {}
    if payload.get("ok") is not True:
        payload = mask_error(payload, secrets)
        raise SlackApiError(
            _format_slack_error_message(method, cast(SlackResponse, payload)),
            slack_error=str(payload.get("error", "unknown_error")),
            payload=payload,
        )
    return payload


@contextmanager
def refusals_denied(path_spec: PathSpec) -> Iterator[None]:
    """Report a conversation Slack will not show as permission denied.

    ``not_in_channel``, ``missing_scope`` and the rest are Slack declining
    to show what the path names, never the conversation saying it is
    empty, so the path answers the way a directory the caller may not
    open does: ls names it and fails, find reports it and walks on.

    Args:
        path_spec (PathSpec): the path the operation was asked about.
    """
    try:
        yield
    except SlackApiError as exc:
        if exc.slack_error not in REFUSED_ERRORS:
            raise
        logger.debug("slack %s refused: %s", path_spec.virtual, exc)
        raise eacces(path_spec) from exc


class HttpSlackTransport:
    """HTTP calls and per-command responses for one Slack account.

    Args:
        config (SlackConfig): credentials and API endpoint.
        pool (SessionPool): the client's keep-alive sessions.
    """

    def __init__(self, config: SlackConfig, pool: SessionPool) -> None:
        self.config = config
        self.pool = pool
        self.answers = CommandAnswers()

    def _credentials(self) -> tuple[str, str]:
        return (
            reveal_secret(self.config.token),
            reveal_secret(self.config.search_token) or "",
        )

    def mask(self, text: str) -> str:
        return mask_values(text, self._credentials())

    def search_available(self) -> bool:
        if reveal_secret(self.config.search_token):
            return True
        token: str = reveal_secret(self.config.token)
        return token.startswith("xoxp-")

    def auth_headers(self, method: str = "") -> dict[str, str]:
        token: str = reveal_secret(self.config.token)
        if method.startswith("search."):
            token = reveal_secret(self.config.search_token) or token
        return {"Authorization": f"Bearer {token}"}

    async def call(
        self,
        endpoint: str,
        params: dict[str, Any] | None = None,
        body: dict[str, Any] | None = None,
        *,
        form: bool = False,
    ) -> dict[str, Any]:
        headers = self.auth_headers(endpoint)
        secrets = self._credentials()
        check = partial(_checked, endpoint, secrets=secrets)
        headers["Content-Type"] = (
            "application/x-www-form-urlencoded"
            if form
            else "application/json; charset=utf-8"
        )

        async def send(read: ReadMode) -> Any:
            return await api_request(
                "GET" if body is None else "POST",
                f"{self.config.base_url.rstrip('/')}/{endpoint}",
                error_of=partial(_error_of, method=endpoint, secrets=secrets),
                headers=headers,
                params=params,
                json_body=None if form else body,
                data=urlencode(
                    {
                        name: lossy_text(value)
                        if isinstance(value, str)
                        else value
                        for name, value in (body or {}).items()
                    }
                )
                if form
                else None,
                read=read,
                session=self.pool,
            )

        data = (
            await self.answers.ask([endpoint, params], send, check)
            if body is None
            else await self.answers.change(partial(send, "json"))
        )
        return check(data)

    async def upload_bytes(self, url: str, data: bytes) -> None:
        """Send a file's bytes to the URL ``files.getUploadURLExternal`` issued.

        The URL is presigned, so the request carries no token.

        Args:
            url (str): the issued ``upload_url``.
            data (bytes): the file's bytes.
        """
        await api_request(
            "POST",
            url,
            error_of=status_error,
            data=data,
            read="none",
            session=self.pool,
        )

    def download_file_stream(self, url: str) -> AsyncGenerator[bytes, None]:
        """Stream an attachment with bounded reads and response cleanup.

        Args:
            url (str): attachment download URL.
        """
        return api_stream(
            url,
            error_of=status_error,
            headers=self.auth_headers(),
            session=self.pool,
        )


async def download_file(
    transport: HttpSlackTransport,
    url: str,
    offset: int = 0,
    size: int | None = None,
) -> bytes:
    """Download a Slack-hosted file blob, optionally only a byte range.

    Takes the window rather than a prepared header so the answer can be
    checked against it: Slack serves files from a CDN, and a server is
    free to ignore Range and reply 200 with the whole file, which
    ``api_request`` then trims.

    Args:
        transport (HttpSlackTransport): Slack API transport.
        url (str): Slack file URL (typically url_private_download).
        offset (int): first byte to read.
        size (int | None): how many bytes, or None for the rest.

    Returns:
        bytes: raw file content.
    """
    data: bytes = await api_request(
        "GET",
        url,
        error_of=status_error,
        headers=transport.auth_headers(),
        read="bytes",
        window=window_for(offset, size),
        session=transport.pool,
    )
    return data
