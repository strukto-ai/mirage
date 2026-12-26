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

import asyncio
import base64
import math
from collections.abc import AsyncIterator, Mapping
from contextlib import asynccontextmanager

import pytest
from aiohttp import web

from mirage.auth.oauth.config import OAuthConfig, carries_credentials
from mirage.auth.oauth.grant import (
    GrantTokenManager,
    OAuthGrantError,
    described,
    issuer_of,
    resource_metadata_urls,
    server_metadata_urls,
    token_answer,
    token_endpoint_of,
    token_request,
)
from mirage.types import JsonValue


@asynccontextmanager
async def served(
    routes: Mapping[str, tuple[int, JsonValue]],
    located: Mapping[str, str] | None = None,
) -> AsyncIterator[str]:
    """Serve each path's status and JSON body on a free port; 404 for
    any other path. Yields the origin; ``{origin}`` in a body names it,
    and in ``located``, each path's ``Location`` header.

    Args:
        routes (Mapping[str, tuple[int, JsonValue]]): status and body by
            path.
        located (Mapping[str, str] | None): a ``Location`` by path.
    """
    origin = ""

    async def answer(request: web.Request) -> web.Response:
        status, body = routes.get(request.path, (404, {"error": "nope"}))
        text = web.json_response(body).text or ""
        where = (located or {}).get(request.path)
        return web.Response(
            status=status,
            text=text.replace("{origin}", origin),
            content_type="application/json",
            headers=(
                {}
                if where is None
                else {"Location": where.replace("{origin}", origin)}
            ),
        )

    app = web.Application()
    app.router.add_route("*", "/{tail:.*}", answer)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    port = runner.addresses[0][1]
    origin = f"http://127.0.0.1:{port}"
    try:
        yield origin
    finally:
        await runner.cleanup()


def test_client_credentials_send_the_secret_as_basic_auth():
    oauth = OAuthConfig(
        client_id="a b", client_secret="s:1", scope="read write"
    )
    headers, body = token_request(oauth, None)
    assert body == b"grant_type=client_credentials&scope=read%20write"
    pair = base64.b64decode(headers["Authorization"].removeprefix("Basic "))
    assert pair == b"a%20b:s%3A1"
    assert headers["Content-Type"] == "application/x-www-form-urlencoded"


def test_an_mcp_token_request_names_its_resource():
    oauth = OAuthConfig(client_id="c", client_secret="s")
    _, body = token_request(oauth, None, "https://h.example/mcp")
    assert body == (
        b"grant_type=client_credentials&resource=https%3A%2F%2Fh.example%2Fmcp"
    )


@pytest.mark.parametrize("echoed", ["r%2Bsecret", "r%2bsecret"])
@pytest.mark.asyncio
async def test_a_refusal_echoing_the_encoded_token_is_masked(echoed):
    routes: dict[str, tuple[int, JsonValue]] = {
        "/token": (
            400,
            {
                "error": "invalid_grant",
                "error_description": f"refresh {echoed} expired",
            },
        )
    }
    async with served(routes) as origin:
        grant = GrantTokenManager(
            OAuthConfig(
                client_id="c",
                refresh_token="r+secret",
                token_url=f"{origin}/token",
            )
        )
        try:
            with pytest.raises(OAuthGrantError) as caught:
                await grant.get_token()
        finally:
            await grant.close()
    assert "secret" not in str(caught.value)


def test_a_refresh_token_uses_its_grant_and_a_public_client_names_itself():
    oauth = OAuthConfig(client_id="c", refresh_token="r")
    headers, body = token_request(oauth, "r2")
    assert body == b"grant_type=refresh_token&refresh_token=r2&client_id=c"
    assert "Authorization" not in headers


@pytest.mark.parametrize(
    "body, answer",
    [
        (b'{"access_token":"t","expires_in":60}', ("t", 60.0, None)),
        (b'{"access_token":"t","refresh_token":"r2"}', ("t", math.inf, "r2")),
        (b'{"access_token":"t","expires_in":true}', ("t", math.inf, None)),
    ],
)
def test_a_token_answer_gives_the_token_its_life_and_a_rotated_refresh(
    body, answer
):
    assert token_answer(body) == answer


@pytest.mark.parametrize(
    "body, error",
    [
        (b"nope", "the token answer is not JSON"),
        (b"[]", "the token answer is not a JSON object"),
        (b'{"token_type":"bearer"}', "the token answer holds no access_token"),
    ],
)
def test_a_token_answer_without_a_token_is_refused(body, error):
    with pytest.raises(OAuthGrantError, match=error):
        token_answer(body)


def test_invalid_bearer_is_refused_without_quoting_the_token():
    with pytest.raises(OAuthGrantError) as caught:
        token_answer(b'{"access_token":"secret\\r\\nX-Other: x"}')
    assert str(caught.value) == "the access_token cannot be sent in a header"


@pytest.mark.asyncio
async def test_late_401_preserves_a_new_grant_with_the_same_token():
    routes: dict[str, tuple[int, JsonValue]] = {
        "/token": (200, {"access_token": "same"})
    }
    async with served(routes) as origin:
        oauth = OAuthConfig(
            client_id="c", client_secret="s", token_url=f"{origin}/token"
        )
        async with GrantTokenManager(oauth) as grant:
            first, previous = await grant.bearer()
            grant.expire(previous)
            second, current = await grant.bearer()
            assert first == second == "Bearer same"
            assert current != previous
            grant.expire(previous)
            assert await grant.bearer() == (second, current)


def test_resource_metadata_is_tried_under_the_path_then_the_origin():
    assert resource_metadata_urls("https://h.example/v1/mcp/") == [
        "https://h.example/.well-known/oauth-protected-resource/v1/mcp",
        "https://h.example/.well-known/oauth-protected-resource",
    ]
    assert resource_metadata_urls("https://h.example") == [
        "https://h.example/.well-known/oauth-protected-resource"
    ]


@pytest.mark.parametrize(
    "url, origin",
    [
        ("https://user:pass@h.example/mcp", "https://h.example"),
        ("https://H.example:443/mcp", "https://h.example"),
        ("http://h.example:8080/mcp", "http://h.example:8080"),
        ("http://[::1]:9/mcp", "http://[::1]:9"),
    ],
)
def test_metadata_urls_name_the_origin_without_credentials(url, origin):
    assert resource_metadata_urls(url)[-1] == (
        f"{origin}/.well-known/oauth-protected-resource"
    )


def test_server_metadata_is_tried_as_oauth_then_openid():
    assert server_metadata_urls("https://accounts.google.com/") == [
        "https://accounts.google.com/.well-known/oauth-authorization-server",
        "https://accounts.google.com/.well-known/openid-configuration",
    ]
    assert server_metadata_urls("https://auth.example/tenant") == [
        "https://auth.example/.well-known/oauth-authorization-server/tenant",
        "https://auth.example/.well-known/openid-configuration/tenant",
        "https://auth.example/tenant/.well-known/openid-configuration",
    ]


@pytest.mark.parametrize(
    "text, said",
    [
        (
            '{"error":"invalid_client","error_description":"not found."}',
            ": invalid_client (not found.)",
        ),
        ('{"error":"unsupported_grant_type"}', ": unsupported_grant_type"),
        ('{"error":""}', ""),
        ("[1]", ""),
        ("<html>", ""),
    ],
)
def test_a_refusal_says_its_oauth_error(text, said):
    assert described(text) == said


@pytest.mark.asyncio
async def test_discovery_falls_back_to_the_origin_and_openid_metadata():
    routes: dict[str, tuple[int, JsonValue]] = {
        "/.well-known/oauth-protected-resource": (
            200,
            {"authorization_servers": ["{origin}/tenant"]},
        ),
        "/tenant/.well-known/openid-configuration": (
            200,
            {"issuer": "{origin}/tenant", "token_endpoint": "{origin}/token"},
        ),
    }
    async with served(routes) as origin:
        grant = GrantTokenManager(
            OAuthConfig(client_id="c", client_secret="s"),
            resource=f"{origin}/mcp",
        )
        try:
            assert await grant.endpoint() == f"{origin}/token"
        finally:
            await grant.close()


@pytest.mark.parametrize(
    "named, issuer, found",
    [
        ("{origin}/", "{origin}", True),
        ("{origin}", "https://elsewhere.example", False),
        ("{origin}", None, False),
    ],
)
@pytest.mark.asyncio
async def test_metadata_counts_only_for_the_issuer_the_resource_named(
    named, issuer, found
):
    routes: dict[str, tuple[int, JsonValue]] = {
        "/.well-known/oauth-protected-resource": (
            200,
            {"authorization_servers": [named]},
        ),
        "/.well-known/oauth-authorization-server": (
            200,
            {"token_endpoint": "{origin}/token"}
            | ({} if issuer is None else {"issuer": issuer}),
        ),
    }
    async with served(routes) as origin:
        grant = GrantTokenManager(
            OAuthConfig(client_id="c", client_secret="s"),
            resource=f"{origin}/mcp",
        )
        try:
            if found:
                assert await grant.endpoint() == f"{origin}/token"
            else:
                with pytest.raises(OAuthGrantError):
                    await grant.endpoint()
        finally:
            await grant.close()


@pytest.mark.asyncio
async def test_a_discovered_endpoint_over_plain_http_gets_no_credentials():
    routes: dict[str, tuple[int, JsonValue]] = {
        "/.well-known/oauth-protected-resource": (
            200,
            {"authorization_servers": ["{origin}"]},
        ),
        "/.well-known/oauth-authorization-server": (
            200,
            {
                "issuer": "{origin}",
                "token_endpoint": "http://auth.example/token",
            },
        ),
    }
    async with served(routes) as origin:
        grant = GrantTokenManager(
            OAuthConfig(client_id="c", client_secret="s"),
            resource=f"{origin}/mcp",
        )
        try:
            with pytest.raises(OAuthGrantError) as caught:
                await grant.endpoint()
        finally:
            await grant.close()
    assert str(caught.value) == (
        "the token endpoint http://auth.example/token is not https; "
        "no credentials go to it"
    )


@pytest.mark.asyncio
async def test_a_later_grant_from_the_config_starts_from_the_rotated_token():
    held = ["rotating-1"]

    async def token(request: web.Request) -> web.Response:
        form = await request.post()
        if form.get("refresh_token") != held[-1]:
            return web.json_response({"error": "invalid_grant"}, status=400)
        held.append(f"rotating-{len(held) + 1}")
        return web.json_response(
            {
                "access_token": f"access-{len(held)}",
                "expires_in": 3600,
                "refresh_token": held[-1],
            }
        )

    app = web.Application()
    app.router.add_post("/token", token)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    oauth = OAuthConfig(
        client_id="c",
        refresh_token="rotating-1",
        token_url=f"http://127.0.0.1:{runner.addresses[0][1]}/token",
    )
    try:
        earlier = GrantTokenManager(oauth)
        first = GrantTokenManager(oauth)
        try:
            assert await first.get_token() == "access-2"
        finally:
            await first.close()
        later = GrantTokenManager(oauth)
        try:
            assert await later.get_token() == "access-3"
        finally:
            await later.close()
        try:
            assert await earlier.get_token() == "access-4"
        finally:
            await earlier.close()
    finally:
        await runner.cleanup()


@asynccontextmanager
async def rotating(
    prefix: str, refusal: asyncio.Event | None = None
) -> AsyncIterator[str]:
    """A token endpoint at ``/token`` that rotates ``<prefix>-1`` on each use
    and refuses a token it retired once ``refusal`` is set (at once with
    none); at ``/fixed`` one that answers only ``<prefix>-1``, and never
    rotates. Yields the origin."""
    held = [f"{prefix}-1"]

    async def token(request: web.Request) -> web.Response:
        form = await request.post()
        if form.get("refresh_token") != held[-1]:
            if refusal is not None:
                await refusal.wait()
            return web.json_response({"error": "invalid_grant"}, status=400)
        held.append(f"{prefix}-{len(held) + 1}")
        return web.json_response(
            {
                "access_token": f"access-{len(held)}",
                "expires_in": 3600,
                "refresh_token": held[-1],
            }
        )

    async def fixed(request: web.Request) -> web.Response:
        form = await request.post()
        if form.get("refresh_token") != f"{prefix}-1":
            return web.json_response({"error": "invalid_grant"}, status=400)
        return web.json_response({"access_token": "fixed", "expires_in": 3600})

    app = web.Application()
    app.router.add_post("/token", token)
    app.router.add_post("/fixed", fixed)
    runner = web.AppRunner(app)
    await runner.setup()
    site = web.TCPSite(runner, "127.0.0.1", 0)
    await site.start()
    try:
        yield f"http://127.0.0.1:{runner.addresses[0][1]}"
    finally:
        await runner.cleanup()


@pytest.mark.asyncio
async def test_two_grants_refreshing_at_once_both_get_a_token():
    refusal = asyncio.Event()
    async with rotating("racing", refusal) as origin:
        oauth = OAuthConfig(
            client_id="c",
            refresh_token="racing-1",
            token_url=f"{origin}/token",
        )
        first, second = GrantTokenManager(oauth), GrantTokenManager(oauth)
        try:
            runs = [
                asyncio.ensure_future(grant.get_token())
                for grant in (first, second)
            ]
            await asyncio.wait(runs, return_when=asyncio.FIRST_COMPLETED)
            refusal.set()
            tokens = await asyncio.gather(*runs)
        finally:
            refusal.set()
            await first.close()
            await second.close()
    assert sorted(tokens) == ["access-2", "access-3"]


@pytest.mark.asyncio
async def test_registrations_sharing_a_token_keep_their_own_rotations():
    async with rotating("shared") as origin:
        rotates = GrantTokenManager(
            OAuthConfig(
                client_id="c",
                refresh_token="shared-1",
                token_url=f"{origin}/token",
            )
        )
        stays = GrantTokenManager(
            OAuthConfig(
                client_id="c",
                refresh_token="shared-1",
                token_url=f"{origin}/fixed",
            )
        )
        try:
            assert await rotates.get_token() == "access-2"
            assert await stays.get_token() == "fixed"
        finally:
            await rotates.close()
            await stays.close()


@pytest.mark.parametrize(
    "resource, routes, located",
    [
        ("http://h.example/mcp", {}, {}),
        (
            None,
            {"/.well-known/oauth-protected-resource": (302, {})},
            {"/.well-known/oauth-protected-resource": "{origin}/elsewhere"},
        ),
    ],
)
@pytest.mark.asyncio
async def test_discovery_skips_plain_http_and_redirects(
    resource, routes, located
):
    async with served(routes, located) as origin:
        grant = GrantTokenManager(
            OAuthConfig(client_id="c", client_secret="s"),
            resource=resource or f"{origin}/mcp",
        )
        try:
            with pytest.raises(OAuthGrantError, match="no resource metadata"):
                await grant.endpoint()
        finally:
            await grant.close()


@pytest.mark.parametrize("status", [307, 308])
@pytest.mark.asyncio
async def test_a_token_endpoint_redirect_is_refused_not_followed(status):
    routes: dict[str, tuple[int, JsonValue]] = {
        "/token": (status, {}),
        "/elsewhere": (200, {"access_token": "a", "expires_in": 60}),
    }
    located = {"/token": "{origin}/elsewhere"}
    async with served(routes, located) as origin:
        grant = GrantTokenManager(
            OAuthConfig(
                client_id="c",
                client_secret="s",
                refresh_token="r",
                token_url=f"{origin}/token",
            )
        )
        try:
            with pytest.raises(OAuthGrantError) as caught:
                await grant.get_token()
        finally:
            await grant.close()
    assert str(caught.value) == (
        f"the token endpoint answered {status}: redirect not followed"
    )


@pytest.mark.parametrize(
    "url, carried",
    [
        ("https://auth.example/token", True),
        ("http://127.0.0.1:9/token", True),
        ("http://[::1]:9/token", True),
        ("http://localhost/token", True),
        ("http://auth.example/token", False),
        ("https://", False),
        ("https:///token", False),
        ("https://auth.example:/token", False),
        ("https://auth.example\n", False),
        ("http://localhost\n", False),
        ("https://auth.example/tok\ten", False),
        ("https://auth.example/tok en", False),
        ("https://auth.example/tok%20en", True),
        ("https://auth.example:notaport/token", False),
        ("https://auth.example:65536/token", False),
        ("https://auth.example:0/token", False),
        ("https://user@auth.example/token", False),
        ("ftp://auth.example/token", False),
        ("not a url", False),
    ],
)
def test_credentials_go_over_https_or_to_this_machine(url, carried):
    assert carries_credentials(url) is carried


@pytest.mark.asyncio
async def test_no_metadata_names_every_place_it_was_looked_for():
    async with served({}) as origin:
        grant = GrantTokenManager(
            OAuthConfig(client_id="c", client_secret="s"),
            resource=f"{origin}/mcp",
        )
        try:
            with pytest.raises(OAuthGrantError) as caught:
                await grant.endpoint()
        finally:
            await grant.close()
    assert str(caught.value) == (
        f"no resource metadata at {origin}/.well-known/"
        f"oauth-protected-resource/mcp or {origin}/.well-known/"
        "oauth-protected-resource"
    )


@pytest.mark.asyncio
async def test_a_refused_grant_quotes_its_error_and_masks_the_secrets():
    routes: dict[str, tuple[int, JsonValue]] = {
        "/token": (
            400,
            {
                "error": "invalid_grant",
                "error_description": "Basic YzpzLXNlY3JldA== and r-secret",
            },
        )
    }
    async with served(routes) as origin:
        grant = GrantTokenManager(
            OAuthConfig(
                client_id="c",
                client_secret="s-secret",
                refresh_token="r-secret",
                token_url=f"{origin}/token",
            )
        )
        try:
            with pytest.raises(OAuthGrantError) as caught:
                await grant.get_token()
        finally:
            await grant.close()
    assert str(caught.value) == (
        "the token endpoint answered 400: invalid_grant (Basic *** and ***)"
    )
    assert caught.value.status == 400


def test_metadata_names_the_issuer_and_the_token_endpoint():
    assert issuer_of(b'{"authorization_servers":["https://a"]}') == "https://a"
    assert token_endpoint_of(b'{"token_endpoint":"https://a/t"}') == (
        "https://a/t"
    )
    with pytest.raises(OAuthGrantError, match="names no authorization"):
        issuer_of(b'{"authorization_servers":[]}')
    with pytest.raises(OAuthGrantError, match="names no token endpoint"):
        token_endpoint_of(b"{}")
