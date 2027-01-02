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

from collections.abc import Iterable, Mapping
from typing import Generic, TypeVar

import aiohttp
from yarl import URL

from mirage.auth.http import auth_headers, auth_query, merged
from mirage.auth.oauth.grant import GrantTokenManager
from mirage.core.api.base import SessionClient
from mirage.core.api.client import api_request
from mirage.core.api.config import HTTPConfig
from mirage.core.api.constants import MAX_REPLY, MIN_SECRET_CHARS
from mirage.core.api.errors import (
    ApiError,
    header_secrets,
    without_secrets,
)
from mirage.core.api.types import ApiResponse

_Config = TypeVar("_Config", bound=HTTPConfig)


class _RenewGrant(Exception):
    """Only a service's first HTTP 401 authorizes a replay."""


class HTTPClient(SessionClient, Generic[_Config]):
    """Authenticated, bounded calls to a configured HTTP origin."""

    def __init__(self, config: _Config) -> None:
        """Args:
        config (_Config): the endpoint and credentials.
        """
        super().__init__(retry_connection=False)
        self.config = config
        self.grant = (
            GrantTokenManager(config.oauth)
            if config.oauth is not None
            else None
        )

    async def close(self) -> None:
        """Close the pool, and the grant's when it has one."""
        if self.grant is not None:
            await self.grant.close()
        await super().close()

    async def _request(
        self,
        method: str,
        target: URL,
        query: Iterable[tuple[str, str]],
        headers: Mapping[str, str],
        data: bytes | None,
    ) -> tuple[ApiResponse, tuple[str, ...]]:
        """Send one request; with ``oauth``, carrying the grant's token,
        renewed and sent once more when the service answers 401.

        Returns:
            tuple[ApiResponse, tuple[str, ...]]: what it answered, and the
                credentials sent, which it may quote.
        """
        if target.origin() != URL(self.config.base_url).origin():
            raise ValueError(f"{target} is outside base_url")
        auth_pairs = auth_query(self.config.auth)
        taken = {name for name, _ in auth_pairs}
        pairs = joined(
            [*(pair for pair in query if pair[0] not in taken), *auth_pairs]
        )
        url = URL(f"{target}?{pairs}", encoded=True) if pairs else target
        configured = auth_headers(self.config.headers, self.config.auth)
        outgoing = merged(headers, configured)
        if self.grant is None:
            sent = header_secrets(outgoing)
            return await self._sent(method, url, outgoing, data, sent), sent
        bearer, generation = await self.grant.bearer()
        carried = merged(outgoing, {"Authorization": bearer})
        sent = header_secrets(carried)
        try:
            answer = await self._sent(
                method, url, carried, data, sent, renew=True
            )
            return answer, sent
        except _RenewGrant:
            self.grant.expire(generation)
        bearer, _ = await self.grant.bearer()
        carried = merged(outgoing, {"Authorization": bearer})
        sent += header_secrets(carried)
        return await self._sent(method, url, carried, data, sent), sent

    async def _sent(
        self,
        method: str,
        url: URL,
        headers: Mapping[str, str],
        data: bytes | None,
        sent: tuple[str, ...],
        *,
        renew: bool = False,
    ) -> ApiResponse:
        def error_of(response: aiohttp.ClientResponse, text: str) -> Exception:
            if renew and response.status == 401:
                return _RenewGrant()
            return self._error_of(response, text, sent)

        try:
            answer: ApiResponse = await api_request(
                method,
                url,
                error_of=error_of,
                headers=headers,
                data=data,
                read="bytes_response",
                max_body_bytes=MAX_REPLY,
                session=self.pool,
                allow_redirects=False,
                skip_auto_headers=("Content-Type",) if data is None else (),
            )
        except aiohttp.ClientResponseError:
            # Its URL and its parser message (a bad header) can carry the key.
            raise aiohttp.ClientError("the reply is not valid HTTP") from None
        if 300 <= answer.status < 400:
            raise self._http_error(answer.status, "redirect not followed")
        return answer

    def _error_of(
        self,
        response: aiohttp.ClientResponse,
        text: str,
        sent: tuple[str, ...],
    ) -> Exception:
        """The error a reply with an error status is, in the service's own
        words."""
        wait = response.headers.get("Retry-After")
        return self._http_error(
            response.status,
            self._masked(text.rstrip("\n"), sent),
            None if wait is None else self._masked(wait, sent),
            sent,
        )

    def _masked(self, text: str, sent: tuple[str, ...]) -> str:
        """A service's words without the credentials it may echo: those
        configured, and those its request carried.

        Args:
            text (str): what the service said.
            sent (tuple[str, ...]): what the request it answers carried.
        """
        secrets = [
            value
            for one in (self.config.headers or {}).values()
            if len(value := one.get_secret_value()) >= MIN_SECRET_CHARS
        ]
        if self.config.auth is not None:
            secrets.append(self.config.auth.token.get_secret_value())
        configured = auth_headers(self.config.headers, self.config.auth)
        return without_secrets(
            text, [*secrets, *header_secrets(configured), *sent]
        )

    def _http_error(
        self,
        status: int,
        body: str,
        retry_after: str | None = None,
        sent: tuple[str, ...] = (),
    ) -> Exception:
        return ApiError(f"HTTP {status}", status)


def joined(pairs: Iterable[tuple[str, str]]) -> str:
    """Percent-encoded pairs as a query string or form body."""
    return "&".join(f"{name}={value}" for name, value in pairs)
