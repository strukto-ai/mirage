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

import httpx
import pytest
from mocks.proxy import Proxy
from sqlalchemy.exc import OperationalError

KEY = "Bearer default:ana@starpm.com"


class Upstream:
    """A stand-in mock that answers each path with a status and keeps
    what reached it."""

    def __init__(self, status: int = 200) -> None:
        self.status = status
        self.seen: list[httpx.Request] = []

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.seen.append(request)
        if request.method == "HEAD":
            return httpx.Response(200, headers={"content-length": "3"})
        if request.method == "DELETE":
            return httpx.Response(204)
        body = {"kind": "drive#permission", "id": "p1", "type": "user"}
        return httpx.Response(self.status, json=body)


class Told:
    """A stand-in ``on_share`` that keeps each share it was handed, and
    can fail as a mock that went away does."""

    def __init__(self, failing: bool = False) -> None:
        self.shares: list[tuple] = []
        self.failing = failing

    async def __call__(self, *share) -> None:
        self.shares.append(share)
        if self.failing:
            raise httpx.ConnectError("the mock went away")


def proxied(upstream: Upstream, told: Told) -> httpx.AsyncClient:
    mock = httpx.AsyncClient(
        base_url="http://127.0.0.1:8091",
        transport=httpx.MockTransport(upstream),
    )
    return httpx.AsyncClient(
        base_url="http://gdrive:8090",
        transport=httpx.ASGITransport(app=Proxy(mock, told)),
    )


async def test_a_share_reaches_the_mock_unchanged_and_is_told_whom_it_named():
    upstream, told = Upstream(), Told()
    client = proxied(upstream, told)
    asked = {
        "role": "writer",
        "type": "user",
        "emailAddress": "ben@starpm.com",
    }

    answer = await client.post(
        "/drive/v3/files/f1/permissions",
        params={"sendNotificationEmail": "false", "fields": "id"},
        json=asked,
        headers={"Authorization": KEY},
    )

    sent = upstream.seen[0]
    made = {"kind": "drive#permission", "id": "p1", "type": "user"}
    assert answer.status_code == 200
    assert answer.json() == made
    assert sent.url.path == "/drive/v3/files/f1/permissions"
    assert sent.url.params["sendNotificationEmail"] == "false"
    assert sent.headers["authorization"] == KEY
    assert sent.headers["host"] == "gdrive:8090"
    assert sent.content == (
        b'{"role":"writer","type":"user","emailAddress":"ben@starpm.com"}'
    )
    assert told.shares == [
        (
            KEY,
            "f1",
            {**asked, **made},
            {"sendNotificationEmail": "false", "fields": "id"},
        )
    ]


async def test_a_path_keeps_its_escapes_and_a_read_tells_no_one():
    upstream, told = Upstream(), Told()
    client = proxied(upstream, told)

    await client.get("/v4/spreadsheets/s1/values/Sheet1%21A1")

    assert (
        upstream.seen[0].url.raw_path
        == b"/v4/spreadsheets/s1/values/Sheet1%21A1"
    )
    assert told.shares == []


async def test_listing_a_files_people_tells_no_one():
    upstream, told = Upstream(), Told()

    await proxied(upstream, told).get("/drive/v3/files/f1/permissions")

    assert (len(upstream.seen), told.shares) == (1, [])


async def test_a_share_the_mock_refused_tells_no_one():
    upstream, told = Upstream(status=403), Told()
    client = proxied(upstream, told)

    answer = await client.post("/drive/v3/files/f1/permissions", json={})

    assert answer.status_code == 403
    assert told.shares == []


async def test_a_head_keeps_the_length_of_what_a_get_would_send():
    upstream, told = Upstream(), Told()
    client = proxied(upstream, told)

    answer = await client.head("/drive/v3/files/f1", params={"alt": "media"})

    assert answer.status_code == 200
    assert answer.headers["content-length"] == "3"


async def test_a_deletions_204_goes_back_with_no_length():
    upstream, told = Upstream(), Told()
    client = proxied(upstream, told)

    answer = await client.delete("/drive/v3/files/f1")

    assert answer.status_code == 204
    assert "content-length" not in answer.headers


async def test_an_upload_its_client_dropped_never_reaches_the_mock():
    upstream, told = Upstream(), Told()
    mock = httpx.AsyncClient(
        base_url="http://127.0.0.1:8091",
        transport=httpx.MockTransport(upstream),
    )
    messages = iter(
        [
            {"type": "http.request", "body": b"par", "more_body": True},
            {"type": "http.disconnect"},
        ]
    )
    answered: list[dict] = []

    async def receive() -> dict:
        return next(messages)

    async def send(message: dict) -> None:
        answered.append(message)

    scope = {
        "type": "http",
        "method": "PATCH",
        "path": "/upload/drive/v3/files/f1",
        "query_string": b"uploadType=media",
        "headers": [],
    }
    await Proxy(mock, told)(scope, receive, send)

    assert upstream.seen == []
    assert answered == []


async def test_a_share_whose_email_fails_is_still_answered():
    upstream, told = Upstream(), Told(failing=True)
    client = proxied(upstream, told)

    answer = await client.post("/drive/v3/files/f1/permissions", json={})

    assert answer.status_code == 200
    assert len(told.shares) == 1


@pytest.mark.parametrize(
    "failure",
    [
        httpx.ConnectError("the mock is down"),
        ConnectionRefusedError(),
        OperationalError("SELECT 1", {}, ConnectionRefusedError()),
    ],
)
async def test_a_gate_that_could_not_check_is_answered_as_a_failure(failure):
    async def failing(*request) -> list[tuple[str, str]]:
        raise failure

    upstream = Upstream()
    mock = httpx.AsyncClient(
        base_url="http://127.0.0.1:8091",
        transport=httpx.MockTransport(upstream),
    )
    client = httpx.AsyncClient(
        base_url="http://gmail:8090",
        transport=httpx.ASGITransport(app=Proxy(mock, gate=failing)),
    )

    answer = await client.get("/gmail/v1/users/me/profile")

    assert answer.status_code == 503
    assert upstream.seen == []
