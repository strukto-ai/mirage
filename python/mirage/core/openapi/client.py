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

from yarl import URL

from mirage.auth.http import auth_headers, merged
from mirage.core.api.client import api_request
from mirage.core.api.constants import MAX_REPLY
from mirage.core.api.errors import (
    ApiError,
    ResponseTooLargeError,
    header_secrets,
)
from mirage.core.api.http import HTTPClient, joined
from mirage.core.api.types import ApiResponse
from mirage.core.openapi.config import OpenAPIConfig
from mirage.core.openapi.constants import (
    METHODS,
    MULTIPART_MEDIA,
    OCTET_MEDIA,
)
from mirage.core.openapi.errors import OpenAPIHTTPError, OpenAPIRequestError
from mirage.core.openapi.media import (
    answer_text,
    base_of,
    body_kind,
    multipart_body,
    sent_type,
)
from mirage.core.openapi.request import request_of, requires_cli
from mirage.core.openapi.types import (
    OpenAPIAnswer,
    OpenAPIFile,
    OpenAPIOperation,
    OpenAPIRequest,
)
from mirage.core.render.json import compact_json_bytes
from mirage.io.errors import MemoryExhausted
from mirage.observe.trace import operation_span
from mirage.types import JsonValue
from mirage.utils.ids import IdSource, SystemIdSource


class OpenAPIClient(HTTPClient[OpenAPIConfig]):
    """An API an OpenAPI spec describes: its calls go to the configured
    ``base_url`` with the configured auth; ``fetch_spec`` reads the spec
    URL with neither."""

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
        headers = auth_headers(self.config.headers) if shared else {}
        answer: ApiResponse = await api_request(
            "GET",
            self.config.spec,
            error_of=lambda response, text: self._error_of(
                response, text, header_secrets(headers)
            ),
            headers=headers,
            read="bytes_response",
            max_body_bytes=MAX_REPLY,
            session=self.pool,
            allow_redirects=not headers,
        )
        if 300 <= answer.status < 400:
            raise OpenAPIHTTPError(answer.status, "redirect not followed")
        return bytes(answer.data).decode("utf-8")

    async def execute(
        self,
        operation: OpenAPIOperation,
        arguments: Mapping[str, JsonValue],
        *,
        ids: IdSource | None = None,
    ) -> str | OpenAPIFile:
        """Call one operation with its original typed arguments.

        Args:
            operation (OpenAPIOperation): the installed operation.
            arguments (Mapping[str, JsonValue]): the validated inputs.
            ids (IdSource | None): source for multipart boundaries.

        Returns:
            str | OpenAPIFile: one reply as tool text, less its final
                newline, or as the file it is.

        Raises:
            OpenAPIRequestError: the inputs require a file, cannot form a
                request, or the request failed.
        """
        if requires_cli(operation):
            raise OpenAPIRequestError("files require the CLI")
        try:
            request = request_of(operation, arguments)
        except (ValueError, TypeError, RecursionError) as error:
            raise OpenAPIRequestError(str(error)) from None
        try:
            answer = await self.send(operation, request, ids=ids)
        except MemoryExhausted:
            raise
        except ResponseTooLargeError:
            raise OpenAPIRequestError("OpenAPI response too large") from None
        except OpenAPIHTTPError as error:
            raise OpenAPIRequestError(error.brief) from None
        except ApiError as error:
            if error.status is not None:
                raise OpenAPIRequestError(f"HTTP {error.status}") from None
            raise OpenAPIRequestError("OpenAPI request failed") from None
        except Exception:
            raise OpenAPIRequestError("OpenAPI request failed") from None
        media = answer.headers.get("content-type", "")
        text = answer_text(media, answer.body)
        if text is not None:
            return text
        url = self.config.base_url.rstrip("/") + request.path
        return OpenAPIFile(url, base_of(media) or OCTET_MEDIA, answer.body)

    async def send(
        self,
        operation: OpenAPIOperation,
        request: OpenAPIRequest,
        *,
        ids: IdSource | None = None,
    ) -> OpenAPIAnswer:
        """Send one call and return what it answered; auth wins over a
        header or query param of the same name.

        Args:
            operation (OpenAPIOperation): the operation called.
            request (OpenAPIRequest): its path, query, headers and body.
            ids (IdSource | None): source for multipart boundaries.

        Raises:
            OpenAPIHTTPError: the service answered an error status or a
                redirect, which is never followed: it could carry the
                credentials to another origin.
            aiohttp.ClientError: the answer is not valid HTTP; it quotes
                neither the URL nor the answer.
            ValueError: the request's URL leaves ``base_url``'s origin.
        """
        url = self.config.base_url.rstrip("/") + request.path
        data, media = _body_of(operation, request, ids)
        return await self._call(
            operation.method,
            URL(url),
            request.query,
            merged(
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

    def _http_error(
        self,
        status: int,
        body: str,
        retry_after: str | None = None,
        sent: tuple[str, ...] = (),
    ) -> OpenAPIHTTPError:
        return OpenAPIHTTPError(status, body, retry_after)

    async def _call(
        self,
        method: str,
        target: URL,
        query: Iterable[tuple[str, str]],
        headers: Mapping[str, str],
        data: bytes | None,
    ) -> OpenAPIAnswer:
        attributes = {"mirage.api.kind": "openapi"}
        if method.lower() in METHODS:
            attributes["http.request.method"] = method.upper()
        with operation_span("api.request", attributes) as span:
            try:
                answer, _ = await self._request(
                    method, target, query, headers, data
                )
            except (OpenAPIHTTPError, ApiError) as error:
                if error.status:
                    span.set_attribute(
                        "http.response.status_code", error.status
                    )
                raise
            span.set_attribute("http.response.status_code", answer.status)
            return OpenAPIAnswer(bytes(answer.data), dict(answer.headers))


def _body_of(
    operation: OpenAPIOperation, request: OpenAPIRequest, ids: IdSource | None
) -> tuple[bytes | None, str | None]:
    """A request's body bytes and the Content-Type they go with; None for
    a request without a body."""
    kind = body_kind(operation.body)
    if kind == "multipart" and request.parts is not None:
        source = ids if ids is not None else SystemIdSource()
        boundary = f"mirage-{source.secure_bytes(16).hex()}"
        return (
            multipart_body(request.parts, boundary),
            f"{MULTIPART_MEDIA}; boundary={boundary}",
        )
    if kind == "raw" and request.raw is not None:
        return request.raw, sent_type(str(operation.body))
    if kind == "form" and request.form is not None:
        return joined(request.form).encode(), str(operation.body)
    if kind == "json" and request.has_body:
        return compact_json_bytes(request.json_body), str(operation.body)
    return None, None
