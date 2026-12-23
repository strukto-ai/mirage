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

import base64
from collections.abc import Iterable, Mapping
from typing import Generic, TypeVar

import aiohttp
from yarl import URL

from mirage.accessor.base import SessionAccessor
from mirage.core.api.client import ApiResponse, api_request
from mirage.core.api.config import HTTPConfig
from mirage.core.api.constants import MAX_REPLY
from mirage.core.api.errors import ApiError
from mirage.core.api.grant import GrantTokenManager
from mirage.utils.encoding import percent_encoded

_Config = TypeVar("_Config", bound=HTTPConfig)


class _RenewGrant(Exception):
    """Only a service's first HTTP 401 authorizes a replay."""


class HTTPAccessor(SessionAccessor, Generic[_Config]):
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

    def auth(self) -> tuple[dict[str, str], list[tuple[str, str]]]:
        """The headers and query pairs ``auth`` adds to every call."""
        auth = self.config.auth
        if auth is None:
            return {}, []
        token = auth.token.get_secret_value()
        if auth.type == "bearer":
            return {"Authorization": f"Bearer {token}"}, []
        if auth.type == "header":
            return {str(auth.name): token}, []
        if auth.type == "query":
            return {}, [(str(auth.name), token)]
        pair = base64.b64encode(f"{auth.username}:{token}".encode()).decode()
        return {"Authorization": f"Basic {pair}"}, []

    def headers(self) -> dict[str, str]:
        """The configured headers, read out of their secrets."""
        return {
            name: value.get_secret_value()
            for name, value in (self.config.headers or {}).items()
        }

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
    ) -> ApiResponse:
        """Send one request; with ``oauth``, carrying the grant's token,
        renewed and sent once more when the service answers 401."""
        if self.grant is None:
            return await self._sent(method, target, query, headers, data, {})
        bearer = {"Authorization": f"Bearer {await self.grant.get_token()}"}
        try:
            return await self._sent(
                method, target, query, headers, data, bearer, renew=True
            )
        except _RenewGrant:
            self.grant.expire()
        bearer = {"Authorization": f"Bearer {await self.grant.get_token()}"}
        return await self._sent(method, target, query, headers, data, bearer)

    async def _sent(
        self,
        method: str,
        target: URL,
        query: Iterable[tuple[str, str]],
        headers: Mapping[str, str],
        data: bytes | None,
        bearer: Mapping[str, str],
        *,
        renew: bool = False,
    ) -> ApiResponse:
        def error_of(response: aiohttp.ClientResponse, text: str) -> Exception:
            if renew and response.status == 401:
                return _RenewGrant()
            return self._error_of(response, text)

        if target.origin() != URL(self.config.base_url).origin():
            raise ValueError(f"{target} is outside base_url")
        auth_headers, auth_query = self.auth()
        auth_pairs = [
            (percent_encoded(k), percent_encoded(v)) for k, v in auth_query
        ]
        taken = {name for name, _ in auth_pairs}
        pairs = joined(
            [*(pair for pair in query if pair[0] not in taken), *auth_pairs]
        )
        try:
            answer: ApiResponse = await api_request(
                method,
                URL(f"{target}?{pairs}", encoded=True) if pairs else target,
                error_of=error_of,
                headers=merged(headers, self.headers(), auth_headers, bearer),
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
        self, response: aiohttp.ClientResponse, text: str
    ) -> Exception:
        return self._http_error(response.status, text.rstrip("\n"))

    def _http_error(self, status: int, body: str) -> Exception:
        return ApiError(f"HTTP {status}", status)


def joined(pairs: Iterable[tuple[str, str]]) -> str:
    """Percent-encoded pairs as a query string or form body."""
    return "&".join(f"{name}={value}" for name, value in pairs)


def merged(*layers: Mapping[str, str]) -> dict[str, str]:
    """Header layers merged by name without regard to case, a later layer
    replacing an earlier one."""
    merged: dict[str, tuple[str, str]] = {}
    for layer in layers:
        for name, value in layer.items():
            merged[name.lower()] = (name, value)
    return dict(merged.values())
