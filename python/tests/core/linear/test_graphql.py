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

from unittest.mock import AsyncMock, patch

import pytest
from aioresponses import aioresponses

from mirage.cache.index.scope import command_scope
from mirage.core.linear.client import LinearClient
from mirage.core.linear.config import LinearConfig
from mirage.core.linear.errors import LinearAPIError
from mirage.types import DEFAULT_READ_SPEC


# A faithful Linear never answers without a data object, so these hand the
# client each malformed body directly.
@pytest.mark.asyncio
@pytest.mark.parametrize(
    "body",
    [None, {}, {"data": []}, {"data": None}, {"data": None, "errors": None}],
)
async def test_invalid_graphql_response_is_a_service_error(body):
    async with LinearClient(LinearConfig(api_key="token")) as client:
        with patch(
            "mirage.core.linear.graphql.api_request",
            AsyncMock(return_value=body),
        ):
            with pytest.raises(LinearAPIError, match="no data object"):
                await client.transport.graphql("query { viewer { id } }")


@pytest.mark.asyncio
async def test_a_command_keeps_no_failure_and_asks_again_after_a_mutation():
    # GraphQL's failure is a 200, so only its body tells it from an answer.
    async with LinearClient(LinearConfig(api_key="token")) as client:
        client.govern(DEFAULT_READ_SPEC)
        url = client.config.base_url
        with aioresponses() as m:
            m.post(url, payload={"errors": [{"message": "try again"}]})
            m.post(url, payload={"data": {"project": "old"}})
            m.post(url, payload={"data": {"moved": True}})
            m.post(url, payload={"data": {"project": "new"}})
            async with command_scope():
                with pytest.raises(LinearAPIError, match="try again"):
                    await client.transport.graphql("query { project }")
                for _ in range(2):
                    assert await client.transport.graphql(
                        "query { project }"
                    ) == {"project": "old"}
                await client.transport.graphql("mutation { move }")
                assert await client.transport.graphql("query { project }") == {
                    "project": "new"
                }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("body", "message"),
    [
        ('{"errors": [{"message": "Entity not found"}]}', "Entity not found"),
        ('{"errors": [{"message": "Rejected token"}]}', "Rejected ***"),
        ('{"errors": null}', "Linear API error: HTTP 400"),
        ("<html>bad gateway</html>", "Linear API error: HTTP 400"),
    ],
)
async def test_an_http_failure_says_linear_s_message_else_its_status(
    body, message
):
    async with LinearClient(LinearConfig(api_key="token")) as client:
        with aioresponses() as m:
            m.post(client.config.base_url, status=400, body=body)
            with pytest.raises(LinearAPIError) as refused:
                await client.transport.graphql("query { viewer { id } }")
    assert (str(refused.value), refused.value.status) == (message, 400)


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "query,status",
    [
        ("query { viewer { id } }", 200),
        ("mutation { move }", 200),
        ("query { viewer { id } }", 401),
    ],
)
async def test_decoded_error_details_mask_the_key(query, status):
    body = (
        r'{"errors":[{"message":"Rejected tok\u0065n",'
        r'"extensions":{"detail":["token",42]}},{"message":"token"}]}'
    )
    async with LinearClient(LinearConfig(api_key="token")) as client:
        with aioresponses() as m:
            m.post(client.config.base_url, status=status, body=body)
            with pytest.raises(LinearAPIError) as refused:
                await client.transport.graphql(query)
    assert str(refused.value) == "Rejected ***"
    assert refused.value.errors == [
        {"message": "Rejected ***", "extensions": {"detail": ["***", 42]}},
        {"message": "***"},
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("status", [200, 400])
async def test_linear_masks_an_echoed_key_in_the_message_and_details(status):
    error = {
        "message": "rejected lin-secret",
        "extensions": {"context": ["lin-secret"]},
    }
    async with LinearClient(LinearConfig(api_key="lin-secret")) as client:
        with aioresponses() as http:
            http.post(
                client.config.base_url,
                status=status,
                payload={"errors": [error]},
            )
            with pytest.raises(LinearAPIError) as refused:
                await client.transport.graphql("query { viewer { id } }")
    assert str(refused.value) == "rejected ***"
    assert refused.value.errors == [
        {"message": "rejected ***", "extensions": {"context": ["***"]}}
    ]
