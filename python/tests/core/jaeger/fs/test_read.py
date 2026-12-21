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
from unittest.mock import AsyncMock, patch

import pytest
from aioresponses import aioresponses

from mirage.accessor.jaeger import JaegerAccessor
from mirage.cache.index.constants import LISTING_TRUST_WINDOW
from mirage.cache.index.scope import command_scope
from mirage.core.jaeger.client import JaegerApiError
from mirage.core.jaeger.fs.read import read
from mirage.core.jaeger.fs.readdir import readdir
from mirage.types import PathSpec, ReadPolicy, ReadSpec
from mirage.vfs.jaeger.config import JaegerConfig

TRACE_A = "a" * 32


@pytest.fixture
def accessor():
    return JaegerAccessor(config=JaegerConfig())


def spec(path: str) -> PathSpec:
    virtual = f"/{path}"
    return PathSpec(vfs_path=path, virtual=virtual, directory=virtual)


def known_service():
    return patch(
        "mirage.core.jaeger.fs.readdir.fetch_services",
        new_callable=AsyncMock,
        return_value=["checkout"],
    )


def trace_doc(trace_id, service):
    return {
        "resourceSpans": [
            {
                "resource": {
                    "attributes": [
                        {
                            "key": "service.name",
                            "value": {"stringValue": service},
                        }
                    ]
                },
                "scopeSpans": [
                    {"spans": [{"traceId": trace_id, "name": "GET /cart"}]}
                ],
            }
        ]
    }


@pytest.mark.asyncio
async def test_read_trace(accessor):
    doc = trace_doc(TRACE_A, "checkout")
    with known_service():
        with patch(
            "mirage.core.jaeger.fs.read.fetch_trace",
            new_callable=AsyncMock,
            return_value=doc,
        ):
            raw = await read(
                accessor,
                spec(f"services/checkout/traces/{TRACE_A}.json"),
            )
    assert json.loads(raw) == doc


@pytest.mark.asyncio
async def test_read_trace_rejects_foreign_service(accessor):
    # stat and ls report this path absent, so cat must agree; reading by id
    # would otherwise serve any trace through any service directory.
    doc = trace_doc(TRACE_A, "checkout")
    with patch(
        "mirage.core.jaeger.fs.readdir.fetch_services",
        new_callable=AsyncMock,
        return_value=["checkout", "search"],
    ):
        with patch(
            "mirage.core.jaeger.fs.read.fetch_trace",
            new_callable=AsyncMock,
            return_value=doc,
        ):
            with pytest.raises(FileNotFoundError):
                await read(
                    accessor,
                    spec(f"services/search/traces/{TRACE_A}.json"),
                )


@pytest.mark.asyncio
async def test_read_trace_rejects_unknown_service(accessor):
    with known_service():
        with patch(
            "mirage.core.jaeger.fs.read.fetch_trace",
            new_callable=AsyncMock,
            return_value=trace_doc(TRACE_A, "nope"),
        ) as fetch:
            with pytest.raises(FileNotFoundError):
                await read(
                    accessor,
                    spec(f"services/nope/traces/{TRACE_A}.json"),
                )
    fetch.assert_not_awaited()


@pytest.mark.asyncio
async def test_read_operations(accessor):
    ops = [{"name": "POST /checkout", "spanKind": "server"}]
    with known_service():
        with patch(
            "mirage.core.jaeger.fs.read.fetch_operations",
            new_callable=AsyncMock,
            return_value=ops,
        ):
            raw = await read(
                accessor, spec("services/checkout/operations.json")
            )
    assert json.loads(raw) == ops


@pytest.mark.asyncio
async def test_read_malformed_trace_id_is_enoent(accessor):
    # A malformed id cannot name an existing trace, so it must not reach the
    # API and come back as a 400.
    fake = AsyncMock()
    with known_service():
        with patch("mirage.core.jaeger.fs.read.fetch_trace", fake):
            with pytest.raises(FileNotFoundError):
                await read(accessor, spec("services/checkout/traces/zzz.json"))
    fake.assert_not_awaited()


@pytest.mark.asyncio
async def test_read_missing_trace_is_enoent(accessor):
    with known_service():
        with patch(
            "mirage.core.jaeger.fs.read.fetch_trace",
            new_callable=AsyncMock,
            side_effect=JaegerApiError("trace not found", 404),
        ):
            with pytest.raises(FileNotFoundError):
                await read(
                    accessor,
                    spec(f"services/checkout/traces/{TRACE_A}.json"),
                )


@pytest.mark.asyncio
async def test_read_server_error_propagates(accessor):
    # A server fault must not read as "this trace does not exist".
    with known_service():
        with patch(
            "mirage.core.jaeger.fs.read.fetch_trace",
            new_callable=AsyncMock,
            side_effect=JaegerApiError("boom", 500),
        ):
            with pytest.raises(JaegerApiError):
                await read(
                    accessor,
                    spec(f"services/checkout/traces/{TRACE_A}.json"),
                )


@pytest.mark.asyncio
async def test_read_unknown_service_is_enoent(accessor):
    with known_service():
        with pytest.raises(FileNotFoundError):
            await read(accessor, spec("services/nope/operations.json"))


@pytest.mark.asyncio
async def test_read_directory_is_eisdir(accessor):
    # A matched directory kind is a real node being read as a file.
    with pytest.raises(IsADirectoryError):
        await read(accessor, spec("services"))


@pytest.mark.asyncio
async def test_one_command_shares_service_names_but_checks_each_trace(
    accessor,
):
    trace_b = "b" * 32
    doc = trace_doc(TRACE_A, "checkout")
    host = accessor.config.host
    with aioresponses() as api:
        api.get(
            f"{host}/api/v3/services",
            payload={"services": ["checkout", "search"]},
        )
        api.get(
            f"{host}/api/v3/traces/{TRACE_A}",
            payload={"result": doc},
            repeat=True,
        )
        api.get(
            f"{host}/api/v3/traces/{trace_b}",
            payload={"result": trace_doc(trace_b, "search")},
        )
        async with accessor, command_scope():
            await readdir(accessor, spec("services"))
            raw = await read(
                accessor, spec(f"services/checkout/traces/{TRACE_A}.json")
            )
            assert json.loads(raw) == doc
            with pytest.raises(FileNotFoundError):
                await read(
                    accessor, spec(f"services/search/traces/{TRACE_A}.json")
                )
            with pytest.raises(FileNotFoundError):
                await read(
                    accessor, spec(f"services/nope/traces/{trace_b}.json")
                )
            raw = await read(
                accessor, spec(f"services/search/traces/{trace_b}.json")
            )
            assert json.loads(raw) == trace_doc(trace_b, "search")
        assert {
            url.path: len(calls) for (_, url), calls in api.requests.items()
        } == {
            "/api/v3/services": 1,
            f"/api/v3/traces/{TRACE_A}": 2,
            f"/api/v3/traces/{trace_b}": 1,
        }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "drop",
    ["forget", "fresh", "expired", "next", "direct", "zero_ttl", "overlap"],
)
@pytest.mark.parametrize("removed", [True, False])
async def test_services_and_operations_refresh_after_a_listing(
    accessor, drop, removed
):
    if drop == "fresh":
        accessor.govern(ReadSpec(policy=ReadPolicy.FRESH))
    if drop == "zero_ttl":
        accessor.govern(ReadSpec(ttl=0))
    path = spec("services/checkout/operations.json")
    updated = [{"name": "POST /updated"}]

    async def check():
        if removed:
            with pytest.raises(FileNotFoundError):
                await read(accessor, path)
        else:
            assert json.loads(await read(accessor, path)) == updated

    with (
        patch("mirage.accessor.responses.time") as clock,
        patch(
            "mirage.core.jaeger.fs.readdir.fetch_services",
            side_effect=[["checkout"], [] if removed else ["checkout"]],
        ) as fetch,
        patch(
            "mirage.core.jaeger.fs.readdir.fetch_operations", return_value=[]
        ),
        patch(
            "mirage.core.jaeger.fs.read.fetch_operations", return_value=updated
        ) as operations,
    ):
        clock.monotonic.return_value = 0.0
        async with command_scope():
            await readdir(accessor, spec("services/checkout"))
            if drop == "forget":
                accessor.forget()
            if drop == "expired":
                clock.monotonic.return_value = LISTING_TRUST_WINDOW
            if drop == "overlap":
                async with command_scope():
                    await check()
            elif drop not in ("next", "direct"):
                await check()
        if drop == "next":
            async with command_scope():
                await check()
        if drop == "direct":
            await check()
        assert fetch.await_count == 2
        assert operations.await_count == (0 if removed else 1)


@pytest.mark.asyncio
async def test_small_operation_files_are_bounded_and_keyed_by_service(
    accessor,
):
    operations = {"large": [{"name": "x" * 8192}]}
    for index in range(9):
        name = f"service{index}"
        operations[name] = [{"name": name}]
    base = accessor.config.host + "/api/v3"
    with aioresponses() as api:
        api.get(base + "/services", payload={"services": list(operations)})
        async with accessor, command_scope():
            for name, body in operations.items():
                api.get(
                    f"{base}/operations?service={name}",
                    payload={"operations": body},
                    repeat=True,
                )
                await readdir(accessor, spec(f"services/{name}"))
            for name, body in operations.items():
                path = spec(f"services/{name}/operations.json")
                assert json.loads(await read(accessor, path)) == body
        assert {
            url.query["service"]: len(calls)
            for (_, url), calls in api.requests.items()
            if url.path == "/api/v3/operations"
        } == {
            name: 2 if name in ("large", "service8") else 1
            for name in operations
        }
