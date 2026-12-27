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

import json
import logging
from collections.abc import Iterator
from contextlib import contextmanager
from functools import partial
from typing import Any, Literal

import aiohttp

from mirage.core.api.client import (
    NO_RETRY,
    ReadMode,
    RetryPolicy,
    SessionPool,
    api_request,
)
from mirage.core.api.errors import (
    ApiError,
    error_body,
    header_secrets,
    mask_error,
)
from mirage.core.api.responses import CommandAnswers
from mirage.core.discord.config import DiscordConfig
from mirage.core.discord.constants import (
    DISCORD_API,
    GONE_STATUS,
    MAX_RETRIES,
    REFUSED_STATUSES,
)
from mirage.errors.fs import eacces, enoent
from mirage.types import PathSpec
from mirage.utils.filetype import mime_type_for
from mirage.vfs.secrets import reveal_secret

logger = logging.getLogger(__name__)

# GET is the only verb that waits out a 429: reads are safe to repeat, and
# the delay comes from the JSON body's retry_after (Discord's convention).
# Mutations surface the 429 immediately so the caller decides.
_RATE_LIMIT_RETRY = RetryPolicy(
    statuses=frozenset({429}), max_retries=MAX_RETRIES - 1, delay_source="body"
)


@contextmanager
def refusals_denied(path_spec: PathSpec) -> Iterator[None]:
    """Report a channel Discord will not show as permission denied.

    A 401 or 403 (Missing Access) is Discord declining to show what the
    path names, never the channel saying it is empty, so the path answers
    the way a directory the caller may not open does: ls names it and
    fails, find reports it and walks on. A 404 is the channel gone since
    it was listed. Any other failure, a 429 that outlasted its retries
    among them, propagates.

    Args:
        path_spec (PathSpec): the path the operation was asked about.
    """
    try:
        yield
    except ApiError as exc:
        if exc.status in REFUSED_STATUSES:
            logger.debug("discord %s refused: %s", path_spec.virtual, exc)
            raise eacces(path_spec) from exc
        if exc.status == GONE_STATUS:
            raise enoent(path_spec) from exc
        raise


class DiscordApiError(ApiError):
    """A failed Discord call with its endpoint and sanitized response."""

    def __init__(
        self, endpoint: str, status: int, message: str, payload: dict[str, Any]
    ) -> None:
        super().__init__(f"Discord API error ({endpoint}): {message}", status)
        self.endpoint = endpoint
        self.discord_error = "rate_limited" if status == 429 else message
        self.payload = payload


def _discord_error(
    resp: aiohttp.ClientResponse,
    body: str,
    *,
    endpoint: str,
    headers: dict[str, str],
    retried: bool,
) -> DiscordApiError:
    payload = mask_error(error_body(body), header_secrets(headers))
    message = payload.get("message")
    if resp.status == 429:
        if retried:
            message = f"Rate limited after {MAX_RETRIES} attempts"
        else:
            retry = payload.get("retry_after")
            if type(retry) not in (int, float):
                retry = 1
            message = f"Rate limited, retry after {retry}s"
    if not isinstance(message, str) or not message:
        message = f"http_{resp.status}"
    return DiscordApiError(endpoint, resp.status, message, payload)


DiscordMethod = Literal["GET", "POST", "PUT", "PATCH", "DELETE"]
DiscordFile = tuple[str, bytes]


class HttpDiscordTransport:
    """HTTP calls and per-command responses for one Discord account.

    Args:
        config (DiscordConfig): credentials and API endpoint.
        pool (SessionPool): the client's keep-alive sessions.
    """

    def __init__(self, config: DiscordConfig, pool: SessionPool) -> None:
        self.config = config
        self.pool = pool
        self.answers = CommandAnswers()

    async def call(
        self,
        method: DiscordMethod,
        endpoint: str,
        params: dict[str, Any] | None = None,
        body: dict[str, Any] | None = None,
        form: aiohttp.FormData | None = None,
    ) -> Any:
        headers = {"Authorization": f"Bot {reveal_secret(self.config.token)}"}
        sends_json = method in ("POST", "PATCH") and form is None

        async def send(read: ReadMode) -> Any:
            return await api_request(
                method,
                f"{(self.config.base_url or DISCORD_API).rstrip('/')}{endpoint}",
                error_of=partial(
                    _discord_error,
                    endpoint=endpoint,
                    headers=headers,
                    retried=method == "GET",
                ),
                headers=headers,
                params=params,
                json_body=(body or {}) if sends_json else None,
                data=form,
                retry=_RATE_LIMIT_RETRY if method == "GET" else NO_RETRY,
                read=read,
                session=self.pool,
            )

        if method == "GET":
            return await self.answers.ask([endpoint, params], send)
        return await self.answers.change(
            partial(send, "none" if method in ("PUT", "DELETE") else "json")
        )

    async def post_files(
        self,
        endpoint: str,
        body: dict[str, Any],
        files: list[DiscordFile],
    ) -> dict[str, Any]:
        """POST a message with attachments, as Discord takes them: a
        multipart body whose ``payload_json`` part is the JSON body and whose
        ``files[n]`` parts are the files, each named by an ``attachments``
        entry of the same id.

        Args:
            endpoint (str): API path, e.g. ``/channels/{id}/messages``.
            body (dict[str, Any]): the message fields.
            files (list[DiscordFile]): each file's name and bytes.
        """
        form = aiohttp.FormData()
        payload = {
            **body,
            "attachments": [
                {"id": i, "filename": name}
                for i, (name, _) in enumerate(files)
            ],
        }
        form.add_field(
            "payload_json",
            json.dumps(payload),
            content_type="application/json",
        )
        for i, (name, blob) in enumerate(files):
            form.add_field(
                f"files[{i}]",
                blob,
                filename=name,
                content_type=mime_type_for(name),
            )
        data: dict[str, Any] = await self.call("POST", endpoint, form=form)
        return data
