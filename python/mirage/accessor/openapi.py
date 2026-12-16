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
import secrets
from collections.abc import Iterable, Mapping

import aiohttp
from yarl import URL

from mirage.accessor.base import SessionAccessor
from mirage.core.api.client import ApiResponse, api_request
from mirage.core.api.grant import GrantTokenManager
from mirage.core.openapi.config import OpenAPIConfig
from mirage.core.openapi.constants import MAX_REPLY, MULTIPART_MEDIA
from mirage.core.openapi.errors import OpenAPIHTTPError
from mirage.core.openapi.media import body_kind, multipart_body, sent_type
from mirage.core.openapi.request import percent_encoded
from mirage.core.openapi.types import (
    OpenAPIAnswer,
    OpenAPIOperation,
    OpenAPIRequest,
)
from mirage.core.render.json import compact_json_bytes


def _error_of(resp: aiohttp.ClientResponse, text: str) -> Exception:
    return OpenAPIHTTPError(resp.status, text.rstrip("\n"))


class OpenAPIAccessor(SessionAccessor):
    """An API an OpenAPI spec describes: its calls go to the configured
    ``base_url`` with the configured auth; ``fetch_spec`` reads the spec
    URL with neither."""

    def __init__(self, config: OpenAPIConfig) -> None:
        """Args:
        config (OpenAPIConfig): the spec, base URL and auth.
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

    async def fetch_spec(self) -> str:
        """The spec's text from its URL, fetched without credentials, and
        with the configured headers only on ``base_url``'s origin, where
        a redirect is then refused rather than followed with them.

        Raises:
            OpenAPIHTTPError: the URL answered an error status, or a
                redirect while carrying the configured headers.
        """
        shared = (
            URL(self.config.spec).origin()
            == URL(self.config.base_url).origin()
        )
        headers = self.headers() if shared else {}
        answer: ApiResponse = await api_request(
            "GET",
            self.config.spec,
            error_of=_error_of,
            headers=headers,
            read="bytes_response",
            max_body_bytes=MAX_REPLY,
            session=self.pool,
            allow_redirects=not headers,
        )
        if 300 <= answer.status < 400:
            raise OpenAPIHTTPError(answer.status, "redirect not followed")
        return bytes(answer.data).decode("utf-8")

    async def send(
        self, operation: OpenAPIOperation, request: OpenAPIRequest
    ) -> OpenAPIAnswer:
        """Send one call and return what it answered; auth wins over a
        header or query param of the same name.

        Args:
            operation (OpenAPIOperation): the operation called.
            request (OpenAPIRequest): its path, query, headers and body.

        Raises:
            OpenAPIHTTPError: the service answered an error status or a
                redirect, which is never followed: it could carry the
                credentials to another origin.
            aiohttp.ClientError: the answer is not valid HTTP; it quotes
                neither the URL nor the answer.
            ValueError: the request's URL leaves ``base_url``'s origin.
        """
        url = self.config.base_url.rstrip("/") + request.path
        data, media = _body_of(operation, request)
        return await self._call(
            operation.method,
            URL(url),
            request.query,
            _merged(
                request.headers,
                {"Content-Type": media} if media is not None else {},
            ),
            data,
        )

    async def follow(
        self, url: str, headers: Mapping[str, str] | None = None
    ) -> OpenAPIAnswer:
        """GET the next page at a URL an answer named, with the first
        page's header params and the same auth; only on ``base_url``'s
        origin.

        Args:
            url (str): the absolute URL.
            headers (Mapping[str, str] | None): the header params the
                first page was sent with, cookies among them.

        Raises:
            OpenAPIHTTPError: the service answered an error status or a
                redirect.
            aiohttp.ClientError: the answer is not valid HTTP.
            ValueError: the URL leaves ``base_url``'s origin.
        """
        target = URL(url, encoded=True)
        query: list[tuple[str, str]] = []
        for pair in target.raw_query_string.split("&"):
            if pair:
                name, _, value = pair.partition("=")
                query.append((name, value))
        return await self._call(
            "GET",
            target.with_query(None).with_fragment(None),
            query,
            headers or {},
            None,
        )

    async def close(self) -> None:
        """Close the pool, and the grant's when it has one."""
        if self.grant is not None:
            await self.grant.close()
        await super().close()

    async def _call(
        self,
        method: str,
        target: URL,
        query: Iterable[tuple[str, str]],
        headers: Mapping[str, str],
        data: bytes | None,
    ) -> OpenAPIAnswer:
        """Send one request; with ``oauth``, carrying the grant's token,
        renewed and sent once more when the service answers 401."""
        if self.grant is None:
            return await self._sent(method, target, query, headers, data, {})
        bearer = {"Authorization": f"Bearer {await self.grant.get_token()}"}
        try:
            return await self._sent(
                method, target, query, headers, data, bearer
            )
        except OpenAPIHTTPError as error:
            if error.status != 401:
                raise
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
    ) -> OpenAPIAnswer:
        if target.origin() != URL(self.config.base_url).origin():
            raise ValueError(f"{target} is outside base_url")
        auth_headers, auth_query = self.auth()
        auth_pairs = [
            (percent_encoded(k), percent_encoded(v)) for k, v in auth_query
        ]
        taken = {name for name, _ in auth_pairs}
        joined = _joined(
            [*(pair for pair in query if pair[0] not in taken), *auth_pairs]
        )
        try:
            answer: ApiResponse = await api_request(
                method,
                URL(f"{target}?{joined}", encoded=True) if joined else target,
                error_of=_error_of,
                headers=_merged(headers, self.headers(), auth_headers, bearer),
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
            raise OpenAPIHTTPError(answer.status, "redirect not followed")
        return OpenAPIAnswer(bytes(answer.data), dict(answer.headers))


def _body_of(
    operation: OpenAPIOperation, request: OpenAPIRequest
) -> tuple[bytes | None, str | None]:
    """A request's body bytes and the Content-Type they go with; None for
    a request without a body."""
    kind = body_kind(operation.body)
    if kind == "multipart" and request.parts is not None:
        boundary = f"mirage-{secrets.token_hex(16)}"
        return (
            multipart_body(request.parts, boundary),
            f"{MULTIPART_MEDIA}; boundary={boundary}",
        )
    if kind == "raw" and request.raw is not None:
        return request.raw, sent_type(str(operation.body))
    if kind == "form" and request.form is not None:
        return _joined(request.form).encode(), str(operation.body)
    if kind == "json" and request.has_body:
        return compact_json_bytes(request.json_body), str(operation.body)
    return None, None


def _joined(pairs: Iterable[tuple[str, str]]) -> str:
    """Percent-encoded pairs as a query string or form body."""
    return "&".join(f"{name}={value}" for name, value in pairs)


def _merged(*layers: Mapping[str, str]) -> dict[str, str]:
    """Header layers merged by name without regard to case, a later layer
    replacing an earlier one."""
    merged: dict[str, tuple[str, str]] = {}
    for layer in layers:
        for name, value in layer.items():
            merged[name.lower()] = (name, value)
    return dict(merged.values())
