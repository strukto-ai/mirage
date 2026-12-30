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

import socket
from unittest.mock import AsyncMock

import pytest
import pytest_asyncio
from aiohttp import web
from pydantic import SecretStr

from mirage.core.api.constants import ERROR_BODY_BYTES
from mirage.core.github.client import GitHubClient
from mirage.core.github.config import GhConfig
from mirage.core.github.constants import API_VERSION
from mirage.core.github.errors import GitHubApiError, GitHubConnectionError
from mirage.core.github.repo import login
from mirage.core.github.transport import (
    github_headers,
    graphql_url,
    upload_attachment,
)


def test_github_headers_contains_auth():
    headers = github_headers("ghp_test123")
    assert headers["Authorization"] == "Bearer ghp_test123"
    assert headers["Accept"] == "application/vnd.github+json"
    assert "X-GitHub-Api-Version" in headers


def test_github_headers_without_a_token_carry_no_authorization():
    headers = github_headers(None)
    assert "Authorization" not in headers
    assert headers["Accept"] == "application/vnd.github+json"


def test_config_base_url_defaults_to_none():
    assert GhConfig(token="ghp_test").base_url is None


def test_config_carries_base_url():
    config = GhConfig(token="ghp_test", base_url="http://localhost:1234")
    assert config.base_url == "http://localhost:1234"


SEEN: list[dict] = []
REPLY: dict = {"status": 200, "body": '{"ok":true}'}


async def _echo(request: web.Request) -> web.Response:
    raw = await request.read()
    SEEN.append(
        {
            "method": request.method,
            "path": request.path,
            "query": dict(request.query),
            "body": raw.decode(errors="replace"),
            "raw": raw,
            "content_type": request.headers.get("Content-Type"),
            "accept": request.headers.get("Accept"),
            "authorization": request.headers.get("Authorization"),
            "api_version": request.headers.get("X-GitHub-Api-Version"),
        }
    )
    if isinstance(REPLY["body"], bytes):
        return web.Response(
            status=REPLY["status"],
            body=REPLY["body"],
            content_type=REPLY["content_type"],
        )
    return web.Response(
        status=REPLY["status"],
        text=REPLY["body"],
        content_type="application/json",
        headers={"X-Page": "next"},
    )


@pytest_asyncio.fixture()
async def base_url():
    SEEN.clear()
    REPLY.update({"status": 200, "body": '{"ok":true}'})
    app = web.Application()
    app.router.add_route("*", "/{tail:.*}", _echo)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = site._server.sockets[0].getsockname()[1]
    yield f"http://127.0.0.1:{port}"
    await runner.cleanup()


def _account(base_url: str) -> GitHubClient:
    return GitHubClient(GhConfig(token="t", base_url=base_url))


@pytest_asyncio.fixture()
async def account(base_url):
    async with _account(base_url) as account:
        yield account


@pytest.mark.asyncio
async def test_shared_requests_keep_the_original_token_and_api_base(
    base_url, monkeypatch
):
    base = f"{base_url}/api/v3"
    monkeypatch.setattr("mirage.core.github.client.API_BASE", base)
    config = GhConfig(token="t")
    async with (
        GitHubClient(config) as account,
        _account(f"{base}/") as peer,
    ):
        peer.join([account])
        assert peer.transport is account.transport
        config.token = SecretStr("other")
        async with GitHubClient(config) as other:
            other.join([account])
            assert account.reaches(other)
            assert other.transport is not account.transport
        config.base_url = f"{base_url}/changed"
        assert account.api_base == base
        REPLY["body"] = '{"login":"octo"}'
        assert await login(peer) == "octo"
        await peer.transport.request_raw("POST", "graphql")
        peer.join([account])
        session = peer.pool.get()
    assert session.closed
    assert [(s["path"], s["authorization"]) for s in SEEN] == [
        ("/api/v3/user", "Bearer t"),
        ("/api/graphql", "Bearer t"),
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("config", "reason"),
    [
        (GhConfig(token=""), "attaching files requires authentication"),
        (
            GhConfig(token="private", base_url="https://ghe.example/api/v3"),
            "attaching files is not supported on GitHub Enterprise Server",
        ),
    ],
)
async def test_upload_refused_before_sending_credentials_or_bytes(
    monkeypatch, config, reason
):
    send = AsyncMock()
    monkeypatch.setattr("mirage.core.github.transport.api_request", send)
    async with GitHubClient(config) as client:
        with pytest.raises(GitHubApiError) as caught:
            await upload_attachment(
                client.transport, "a.png", "image/png", "42", b"image"
            )
    assert caught.value.status == 0
    assert str(caught.value) == reason
    send.assert_not_called()


@pytest.mark.asyncio
async def test_request_parameters_preserve_the_endpoint_query(account):
    await account.transport.get("/search/issues?q=repo:o/r", {"page": "2"})
    assert SEEN[0]["query"] == {"q": "repo:o/r", "page": "2"}


@pytest.mark.asyncio
async def test_request_puts_params_on_the_query_and_no_body_on_a_get(account):
    await account.transport.request_raw(
        "GET", "/repos/o/r/git/trees/main", params={"recursive": "1"}
    )
    assert SEEN[0]["query"] == {"recursive": "1"}
    assert SEEN[0]["accept"] == "application/vnd.github+json"
    assert SEEN[0]["api_version"] == API_VERSION
    assert SEEN[0]["body"] == ""


@pytest.mark.asyncio
async def test_request_sends_a_body_as_json(account):
    await account.transport.request_raw(
        "PATCH", "/repos/o/r", {"name": "after"}
    )
    assert SEEN[0]["method"] == "PATCH"
    assert SEEN[0]["body"] == '{"name": "after"}'
    assert "application/json" in (SEEN[0]["content_type"] or "")


# Real gh sends nothing for a fieldless call; an empty JSON object plus a
# content type is a different request, and some endpoints read it as one.
@pytest.mark.asyncio
async def test_request_sends_no_body_when_there_is_nothing_to_send(account):
    await account.transport.request_raw("DELETE", "/repos/o/r")
    assert SEEN[0]["body"] == ""
    assert SEEN[0]["content_type"] is None


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("value", "expected"),
    [(None, "null"), ("text", '"text"'), (False, "false"), (0, "0")],
)
async def test_request_sends_an_explicit_json_scalar(account, value, expected):
    await account.transport.request_raw("POST", "/repos/o/r", value)
    assert SEEN[0]["body"] == expected
    assert "application/json" in (SEEN[0]["content_type"] or "")


@pytest.mark.asyncio
async def test_request_sends_binary_input_verbatim(account):
    data = b"\x00\xff"
    await account.transport.request_raw("POST", "/repos/o/r", data)
    await account.transport.request_raw(
        "POST", "/repos/o/r", data, headers={"content-type": "image/png"}
    )
    assert [s["content_type"] for s in SEEN] == [
        "application/octet-stream",
        "image/png",
    ]
    assert [s["raw"] for s in SEEN] == [data, data]


# The path arrives from a command line and is used verbatim: a brace in it
# is a brace, never a format placeholder that eats the segment it sits in.
@pytest.mark.asyncio
async def test_request_does_not_format_expand_the_path(account):
    await account.transport.request_raw("GET", "/repos/o/r/contents/{tmpl}")
    assert SEEN[0]["path"] == "/repos/o/r/contents/{tmpl}"


@pytest.mark.asyncio
async def test_request_keeps_an_empty_response_empty(account):
    REPLY.update({"status": 204, "body": ""})
    response = await account.transport.request_raw("DELETE", "/repos/o/r")
    assert response.data == b""


@pytest.mark.asyncio
async def test_request_response_retains_metadata_and_overrides_headers(
    account,
):
    response = await account.transport.request_raw(
        "GET", "/repos/o/r", headers={"accept": "text/plain"}
    )
    assert SEEN[0]["accept"] == "text/plain"
    assert response.status == 200
    assert response.data == b'{"ok":true}'
    assert response.headers["x-page"] == "next"


@pytest.mark.asyncio
async def test_request_raises_with_githubs_own_wording_and_status(account):
    REPLY.update({"status": 404, "body": '{"message":"Not Found"}'})
    with pytest.raises(GitHubApiError, match="Not Found") as excinfo:
        await account.transport.request_raw("GET", "/repos/o/r")
    assert excinfo.value.status == 404


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "body,message",
    [
        (
            ' {"message":"Validation Failed", "errors":[{"message":"bad query"}]}\n',
            "Validation Failed",
        ),
        (
            "upstream unavailable\n",
            "Unprocessable Entity",
        ),
        ("", "Unprocessable Entity"),
    ],
)
async def test_request_error_preserves_wire_body_and_request_url(
    account, base_url, body, message
):
    REPLY.update({"status": 422, "body": body})
    with pytest.raises(GitHubApiError) as caught:
        await account.transport.request_raw(
            "GET", "/search/issues", params={"q": "bad query"}
        )
    error = caught.value
    assert str(error) == message
    assert error.body == body
    assert error.url == f"{base_url}/search/issues?q=bad+query"
    assert error.status == 422


# gh's GraphQLEndpoint beside its RESTPrefix (cli/cli internal/ghinstance):
# an Enterprise Server serves GraphQL at /api/graphql, outside /api/v3.
@pytest.mark.parametrize(
    "base,url",
    [
        (None, "https://api.github.com/graphql"),
        ("https://api.github.com", "https://api.github.com/graphql"),
        ("https://ghe.example/api/v3", "https://ghe.example/api/graphql"),
        ("https://ghe.example/api/v3/", "https://ghe.example/api/graphql"),
        ("http://127.0.0.1:5098", "http://127.0.0.1:5098/graphql"),
        (
            "http://127.0.0.1:5098/api/v3x",
            "http://127.0.0.1:5098/api/v3x/graphql",
        ),
    ],
)
def test_graphql_url_pairs_with_the_rest_base_as_gh_does(base, url):
    assert graphql_url(base) == url


@pytest.mark.asyncio
async def test_graphql_goes_outside_an_enterprise_rest_base(base_url):
    # A slash-led `/graphql` is a REST path, as `gh api /graphql` is in gh.
    async with _account(base_url + "/api/v3") as account:
        query = {"query": "{ viewer { login } }"}
        await account.transport.request_raw("POST", "graphql", query)
        await account.transport.request_raw("GET", "/repos/o/r")
        await account.transport.request_raw("GET", "/graphql")
    assert [(seen["method"], seen["path"]) for seen in SEEN] == [
        ("POST", "/api/graphql"),
        ("GET", "/api/v3/repos/o/r"),
        ("GET", "/api/v3/graphql"),
    ]


# `gh api -i` prints a failing response's headers as it prints any other's.
@pytest.mark.asyncio
async def test_request_error_is_bounded_by_the_shared_limit(account):
    prefix = "x" * ERROR_BODY_BYTES
    REPLY.update({"status": 422, "body": prefix + "discarded"})
    with pytest.raises(GitHubApiError) as caught:
        await account.transport.request_raw("GET", "/user")
    assert caught.value.status == 422
    assert caught.value.body == prefix


@pytest.mark.asyncio
async def test_request_error_carries_the_response_headers(account):
    REPLY.update({"status": 404, "body": '{"message":"Not Found"}'})
    with pytest.raises(GitHubApiError) as caught:
        await account.transport.request_raw("GET", "/repos/o/r")
    assert caught.value.headers["x-page"] == "next"
    assert caught.value.headers["content-type"].startswith("application/json")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("mime", "body"),
    [("application/zip", b"PK\x05\x06\xff"), ("text/plain", b"line one\n")],
)
async def test_request_keeps_the_original_bytes(account, mime, body):
    REPLY.update({"status": 200, "body": body, "content_type": mime})
    response = await account.transport.request_raw(
        "GET", "/repos/o/r/actions/runs/1/logs"
    )
    assert response.data == body


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("mime", "body", "expected"),
    [
        ("application/scim+json", b'{"login":"me"}', "me"),
        ("application/json", b'\xef\xbb\xbf{"login":"me"}', "me"),
        ("application/json", b'{"login":12}', ""),
        ("application/json", b"invalid", ""),
        ("text/plain", b'{"login":"me"}', ""),
        ("application/json", b"[]", ""),
    ],
)
async def test_login_reads_only_a_json_account(account, mime, body, expected):
    REPLY.update({"status": 200, "body": body, "content_type": mime})
    assert await login(account) == expected


def _closed_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


# A call that got no response is no status at all: gh names the failure and
# exits at once. Measured against gh 2.85 (2026-09-30): a refused connection
# reads as Go's client reports it, an unknown host as printError words it.
@pytest.mark.asyncio
async def test_a_refused_connection_is_named_as_go_names_it():
    port = _closed_port()
    async with _account(f"http://127.0.0.1:{port}") as account:
        with pytest.raises(GitHubConnectionError) as caught:
            await account.transport.request_raw(
                "GET", "/repos/o/r", params={"per_page": "1"}
            )
    assert str(caught.value) == (
        f'Get "http://127.0.0.1:{port}/repos/o/r?per_page=1": '
        f"dial tcp 127.0.0.1:{port}: connect: connection refused"
    )


@pytest.mark.asyncio
async def test_a_host_that_does_not_resolve_is_named_as_gh_names_it():
    async with _account("http://nowhere.invalid") as account:
        with pytest.raises(GitHubConnectionError) as caught:
            await account.transport.request_raw(
                "POST", "/repos/o/r/issues", {}
            )
    assert str(caught.value) == (
        "error connecting to nowhere.invalid\n"
        "check your internet connection or https://githubstatus.com"
    )
