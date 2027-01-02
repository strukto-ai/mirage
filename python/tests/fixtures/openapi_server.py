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
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Any

from aiohttp import web
from aiohttp.test_utils import TestServer

from mirage.core.api.constants import MAX_REPLY

TITLE = "Fixture Items"
# Where a path ending in /moved redirects: a port nothing listens on.
MOVED_TO = "http://127.0.0.1:9/elsewhere"
# The query auth key a path ending in /slash keeps in its redirect.
SECRET = "sk-live-SECRET-TOKEN-123"
# What a path ending in /malformed answers: a redirect whose Location keeps
# SECRET before a NUL no parser accepts.
MALFORMED = (
    f"HTTP/1.1 301 Moved\r\nLocation: /?api_key={SECRET}\x00\r\n\r\n"
).encode()
# What a path ending in /binary answers: bytes that are not UTF-8.
BINARY = b"%PDF\xff\xfe\x00"
# What a path ending in /picture answers, as image/png.
PICTURE = b"\x89PNG\r\n"
# What a path ending in /utf16 answers, as application/xml in UTF-16.
UTF16 = b"\xff\xfe" + "<x/>".encode("utf-16-le")
# What a path ending in /cjk answers: UTF-16LE text with no NUL byte.
CJK = "中".encode("utf-16-le")
ECHOED = ("authorization", "x-api-key", "x-trace", "x-tenant", "content-type")
# The client ``/oauth/token`` takes, as basic auth, and the token it issues;
# a token starting ``stale`` is answered 401.
OAUTH_BASIC = "Basic Zml4dHVyZS1jbGllbnQ6Zml4dHVyZS1zZWNyZXQ="
OAUTH_TOKEN = "oauth-token"

SPEC: dict[str, Any] = {
    "openapi": "3.0.3",
    "info": {"title": TITLE, "version": "1"},
    "servers": [{"url": "https://elsewhere.example"}],
    "paths": {
        "/items": {
            "get": {
                "operationId": "listItems",
                "description": "List the items.",
                "parameters": [
                    {
                        "name": "limit",
                        "in": "query",
                        "description": "How many.",
                        "schema": {"type": "integer"},
                    },
                    {
                        "name": "X-Trace",
                        "in": "header",
                        "description": "A trace id.",
                        "schema": {"type": "string"},
                    },
                ],
            },
            "post": {
                "operationId": "createItem",
                "summary": "Create an item.",
                "description": "Stores it.",
                "requestBody": {
                    "required": True,
                    "content": {
                        "application/json": {
                            "schema": {
                                "type": "object",
                                "required": ["name"],
                                "properties": {
                                    "name": {"type": "string"},
                                    "tags": {
                                        "type": "array",
                                        "items": {"type": "string"},
                                    },
                                },
                            }
                        }
                    },
                },
            },
        },
        "/items/{id}": {
            "parameters": [
                {
                    "name": "id",
                    "in": "path",
                    "required": True,
                    "schema": {"type": "string"},
                }
            ],
            "put": {
                "operationId": "replaceItem",
                "description": "Replace an item.",
                "requestBody": {
                    "content": {
                        "application/x-www-form-urlencoded": {
                            "schema": {
                                "type": "object",
                                "properties": {
                                    "id": {"type": "string"},
                                    "metadata": {"type": "object"},
                                },
                            },
                            "encoding": {
                                "metadata": {
                                    "style": "deepObject",
                                    "explode": True,
                                }
                            },
                        }
                    }
                },
            },
        },
        "/uploads": {
            "post": {
                "operationId": "upload",
                "summary": "Upload a file.",
                "requestBody": {
                    "content": {
                        "multipart/form-data": {
                            "schema": {
                                "type": "object",
                                "required": ["file"],
                                "properties": {
                                    "file": {
                                        "type": "string",
                                        "format": "binary",
                                    },
                                    "title": {"type": "string"},
                                },
                            }
                        }
                    }
                },
            }
        },
        "/avatars": {
            "post": {
                "operationId": "setAvatar",
                "summary": "Set an avatar.",
                "requestBody": {
                    "content": {
                        "multipart/form-data": {
                            "schema": {
                                "type": "object",
                                "properties": {
                                    "constructor": {
                                        "type": "string",
                                        "format": "binary",
                                    },
                                    "notes": {"type": "string"},
                                    "label": {"type": "string"},
                                },
                            },
                            "encoding": {
                                "constructor": {
                                    "contentType": "image/*, image/png"
                                },
                                "notes": {"contentType": "text/csv"},
                                "label": {"contentType": "application/json"},
                            },
                        }
                    }
                },
            }
        },
        "/blobs": {
            "put": {
                "operationId": "putBlob",
                "summary": "Store bytes.",
                "requestBody": {"content": {"application/octet-stream": {}}},
            }
        },
        "/pages": {
            "get": {
                "operationId": "listPages",
                "summary": "List records a page at a time.",
                "parameters": [
                    {"name": "cursor", "in": "query", "schema": {}},
                    {"name": "linked", "in": "query", "schema": {}},
                    {
                        "name": "X-Tenant",
                        "in": "header",
                        "schema": {"type": "string"},
                    },
                    {
                        "name": "pad",
                        "in": "query",
                        "schema": {"type": "integer"},
                    },
                    {
                        "name": "fault",
                        "in": "query",
                        "schema": {"type": "string"},
                    },
                ],
            }
        },
    },
}
# The records /pages serves, two a page.
RECORDS = ["r1", "r2", "r3", "r4", "r5"]


def page_of(query: dict[str, str], served: int = 0) -> web.Response:
    """One page of ``RECORDS`` after ``cursor``: its next cursor in the
    body, or with ``linked`` a relative Link header; ``pad`` adds that many
    bytes to the page, up to ``MAX_REPLY``. ``fault`` names this page again
    as the next (``repeat``; with ``linked``, its own URL, each answer
    counting the ``served`` requests so no two match), answers a page after
    the first 503 (``broken``), or answers text (``text``)."""
    start = int(query.get("cursor", "0"))
    end = start + 2
    more = end < len(RECORDS)
    fault = query.get("fault")
    if fault == "text":
        return web.Response(text="not json", content_type="text/plain")
    if fault == "broken" and start > 0:
        return web.Response(
            status=503,
            text='{"error":"broken"}',
            content_type="application/json",
        )
    body: dict[str, Any] = {"data": RECORDS[start:end]}
    if "pad" in query:
        pad = int(query["pad"])
        if pad > MAX_REPLY:
            return web.Response(
                status=400,
                text='{"error":"pad"}',
                content_type="application/json",
            )
        body["pad"] = "x" * pad
    headers: dict[str, str] = {}
    if "linked" in query:
        if fault == "repeat":
            body["served"] = served
            headers["Link"] = (
                f'</pages?linked=1&fault=repeat&cursor={start}>; rel="next"'
            )
        elif more:
            headers["Link"] = f'</pages?linked=1&cursor={end}>; rel="next"'
    else:
        body["next_cursor"] = (
            str(start) if fault == "repeat" else str(end) if more else None
        )
    return web.json_response(body, headers=headers)


@dataclass
class FakeAPI:
    """A served copy of ``SPEC``: every call answers with what it received.

    Args:
        url (str): the server's origin.
        requests (list[dict[str, Any]]): every request but the spec's.
        spec_auth (list[str | None]): the Authorization each spec fetch
            carried.
        spec_tenant (list[str | None]): the X-Tenant each spec fetch
            carried.
    """

    url: str
    requests: list[dict[str, Any]] = field(default_factory=list)
    spec_auth: list[str | None] = field(default_factory=list)
    spec_tenant: list[str | None] = field(default_factory=list)
    issue: list[str] = field(default_factory=list)
    grants: list[str] = field(default_factory=list)

    @property
    def spec_url(self) -> str:
        return f"{self.url}/openapi.json"


@asynccontextmanager
async def served_openapi(
    document: dict[str, Any] | None = None,
) -> AsyncIterator[FakeAPI]:
    """A fake API on a free local port, its spec at ``/openapi.json``; a
    path ending in ``/missing`` answers 404, ``/gone`` 404 with no body,
    ``/refused`` a 422 quoting the headers sent, ``/down`` a 502 web page,
    ``/items/slash`` a 301 to ``/items/slash/`` keeping ``SECRET``.

    Args:
        document (dict[str, Any] | None): override the default spec.
    """
    fake = FakeAPI(url="")

    async def spec(request: web.Request) -> web.Response:
        fake.spec_auth.append(request.headers.get("authorization"))
        fake.spec_tenant.append(request.headers.get("x-tenant"))
        return web.json_response(SPEC if document is None else document)

    async def token(request: web.Request) -> web.Response:
        fake.grants.append(await request.text())
        if request.headers.get("authorization") != OAUTH_BASIC:
            return web.json_response({"error": "invalid_client"}, status=401)
        issued = fake.issue.pop(0) if fake.issue else OAUTH_TOKEN
        return web.json_response(
            {
                "access_token": issued,
                "token_type": "bearer",
                "expires_in": 3600,
            }
        )

    async def echo(request: web.Request) -> web.Response:
        seen = {
            "method": request.method,
            "path": request.raw_path.split("?", 1)[0],
            "query": request.rel_url.raw_query_string,
            "headers": {
                name: request.headers[name]
                for name in ECHOED
                if name in request.headers
            },
            "body": await request.text(),
        }
        fake.requests.append(seen)
        bearer = request.headers.get("authorization", "")
        if bearer.startswith("Bearer stale"):
            return web.Response(status=401, text='{"error":"stale"}')
        if seen["path"] == "/pages":
            return page_of(dict(request.rel_url.query), len(fake.requests))
        if seen["path"].endswith("/octets"):
            return web.Response(
                body=b"\x00\x01", content_type="application/octet-stream"
            )
        if seen["path"].endswith("/binary"):
            return web.Response(body=BINARY)
        if seen["path"].endswith("/nul"):
            return web.Response(body=b"a\x00b", content_type="text/plain")
        if seen["path"].endswith("/latin1"):
            return web.Response(body=b"caf\xe9", content_type="text/plain")
        if seen["path"].endswith("/drop"):
            assert request.transport is not None
            request.transport.close()
            return web.Response(status=204)
        if seen["path"].endswith("/cjk"):
            return web.Response(
                body=CJK,
                headers={
                    "Content-Type": (
                        'text/plain; note="x;charset=utf-8"; charset=utf-16le'
                    )
                },
            )
        if seen["path"].endswith("/quoted"):
            return web.Response(
                body=UTF16[2:],
                headers={
                    "Content-Type": (
                        'application/xml; note="x;charset=utf-8"; '
                        "charset=utf-16le"
                    )
                },
            )
        if seen["path"].endswith("/decoy"):
            return web.Response(
                body=UTF16[2:],
                headers={
                    "Content-Type": (
                        "application/xml; xcharset=utf-8; charset=utf-16le"
                    )
                },
            )
        if seen["path"].endswith("/utf16le"):
            return web.Response(
                body=UTF16[2:],
                headers={"Content-Type": "application/xml; charset=utf-16le"},
            )
        if seen["path"].endswith("/utf16"):
            return web.Response(
                body=UTF16,
                headers={"Content-Type": "application/xml; charset=utf-16"},
            )
        if seen["path"].endswith("/huge"):
            return web.Response(body=b"x" * (MAX_REPLY + 1))
        if seen["path"].endswith("/moved"):
            raise web.HTTPFound(MOVED_TO)
        if seen["path"].endswith("/slash"):
            raise web.HTTPMovedPermanently(f"/items/slash/?api_key={SECRET}")
        if seen["path"].endswith("/malformed"):
            assert request.transport is not None
            request.transport.write(MALFORMED)
            request.transport.close()
            return web.Response(status=204)
        if seen["path"].endswith("/missing"):
            return web.Response(status=404, text='{"error":"no such item"}')
        if seen["path"].endswith("/refused"):
            said = {"error": "name taken", "sent": seen["headers"]}
            return web.Response(
                status=422,
                text=json.dumps(said, separators=(",", ":")),
                headers={"Retry-After": "30"},
            )
        if seen["path"].endswith("/down"):
            page = "<!DOCTYPE html>\n<html><body>Bad gateway</body></html>"
            return web.Response(status=502, text=page)
        if seen["path"].endswith("/picture"):
            return web.Response(body=PICTURE, content_type="image/png")
        if seen["path"].endswith("/gone"):
            return web.Response(status=404)
        return web.Response(text=json.dumps(seen, separators=(",", ":")))

    app = web.Application()
    app.router.add_get("/openapi.json", spec)
    app.router.add_post("/oauth/token", token)
    app.router.add_route("*", "/{tail:.*}", echo)
    server = TestServer(app)
    await server.start_server()
    fake.url = str(server.make_url("")).rstrip("/")
    try:
        yield fake
    finally:
        await server.close()
