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

import re
from unittest.mock import AsyncMock, patch

import pytest
from aioresponses import aioresponses

from mirage.accessor.jaeger import JaegerAccessor
from mirage.core.jaeger.fs.readdir import readdir
from mirage.core.render.json import json_bytes
from mirage.types import DirListing, FileType, PathSpec
from mirage.vfs.jaeger import JaegerConfig, JaegerVFS
from mirage.workspace import Workspace

TRACE_A = "a" * 32
TRACE_B = "b" * 32


def _names(listed):
    rows = listed.entries if isinstance(listed, DirListing) else listed
    return [row.name for row in rows]


@pytest.fixture
def accessor():
    return JaegerAccessor(config=JaegerConfig())


def spec(path: str) -> PathSpec:
    virtual = f"/{path}" if path else "/"
    return PathSpec(vfs_path=path, virtual=virtual, directory=virtual)


@pytest.mark.asyncio
async def test_readdir_root(accessor):
    assert _names(await readdir(accessor, spec(""))) == ["services"]


@pytest.mark.asyncio
async def test_readdir_services(accessor):
    with patch(
        "mirage.core.jaeger.fs.readdir.fetch_services",
        new_callable=AsyncMock,
        return_value=["checkout", "search"],
    ):
        result = await readdir(accessor, spec("services"))
    assert _names(result) == ["checkout", "search"]


@pytest.mark.asyncio
async def test_readdir_service_children(accessor):
    operations = ["GET /cart", "POST /cart"]
    with (
        patch(
            "mirage.core.jaeger.fs.readdir.fetch_services",
            new_callable=AsyncMock,
            return_value=["checkout"],
        ),
        patch(
            "mirage.core.jaeger.fs.readdir.fetch_operations",
            new_callable=AsyncMock,
            return_value=operations,
        ),
    ):
        result = await readdir(accessor, spec("services/checkout"))
    assert _names(result) == ["operations.json", "traces"]
    assert result[0].size == len(json_bytes(operations))
    assert result[1].type is FileType.DIRECTORY


@pytest.mark.asyncio
async def test_readdir_unknown_service_raises(accessor):
    # The operations endpoint answers 200 with an empty list for a service
    # that was never seen, so existence has to come from the service list.
    with patch(
        "mirage.core.jaeger.fs.readdir.fetch_services",
        new_callable=AsyncMock,
        return_value=["checkout"],
    ):
        with pytest.raises(FileNotFoundError):
            await readdir(accessor, spec("services/nope"))


@pytest.mark.asyncio
async def test_readdir_traces(accessor):
    with patch(
        "mirage.core.jaeger.fs.readdir.fetch_services",
        new_callable=AsyncMock,
        return_value=["checkout"],
    ):
        with patch(
            "mirage.core.jaeger.fs.readdir.fetch_traces",
            new_callable=AsyncMock,
            return_value={
                TRACE_A: {"resourceSpans": []},
                TRACE_B: {"resourceSpans": []},
            },
        ):
            result = await readdir(accessor, spec("services/checkout/traces"))
    assert _names(result) == [f"{TRACE_A}.json", f"{TRACE_B}.json"]


@pytest.mark.asyncio
async def test_readdir_traces_stores_rendered_size(accessor):
    trace = {
        "resourceSpans": [
            {
                "scopeSpans": [
                    {"spans": [{"traceId": TRACE_A, "name": "GET /pay"}]}
                ]
            }
        ]
    }
    with patch(
        "mirage.core.jaeger.fs.readdir.fetch_services",
        new_callable=AsyncMock,
        return_value=["checkout"],
    ):
        with patch(
            "mirage.core.jaeger.fs.readdir.fetch_traces",
            new_callable=AsyncMock,
            return_value={TRACE_A: trace},
        ):
            listed = await readdir(accessor, spec("services/checkout/traces"))
    assert listed.entries[0].size == len(json_bytes(trace))
    assert listed.entries[0].extra == {"trace_id": TRACE_A}


@pytest.mark.asyncio
async def test_readdir_traces_threads_configured_window():
    configured = JaegerAccessor(
        config=JaegerConfig(
            default_trace_limit=5,
            default_from_timestamp="2026-01-01T00:00:00Z",
        )
    )
    fake = AsyncMock(return_value={})
    with patch(
        "mirage.core.jaeger.fs.readdir.fetch_services",
        new_callable=AsyncMock,
        return_value=["checkout"],
    ):
        with patch("mirage.core.jaeger.fs.readdir.fetch_traces", fake):
            await readdir(
                configured, spec("services/checkout/traces"), limit=10
            )
    assert fake.await_args.kwargs["limit"] == 5
    assert fake.await_args.kwargs["from_timestamp"] == "2026-01-01T00:00:00Z"


@pytest.mark.asyncio
async def test_glob_and_cat_fetch_operations_once():
    url = "http://localhost:16686/api/v3"
    operations = [{"name": "GET /café", "spanKind": "server"}]
    mount = JaegerVFS(JaegerConfig())
    with aioresponses() as api, Workspace({"/j": mount}) as ws:
        api.get(
            url + "/services", payload={"services": ["checkout"]}, repeat=True
        )
        api.get(
            url + "/operations?service=checkout",
            payload={"operations": operations},
            repeat=True,
        )
        result = await ws.shell("cat /j/services/checkout/*.json")
        assert result.exit_code == 0
        assert result.stdout == json_bytes(operations)
        assert {
            url.path: len(calls) for (_, url), calls in api.requests.items()
        } == {"/api/v3/services": 1, "/api/v3/operations": 1}


@pytest.mark.asyncio
async def test_readdir_dotfile_raises(accessor):
    with pytest.raises(FileNotFoundError):
        await readdir(accessor, spec("services/.hidden"))


@pytest.mark.asyncio
async def test_readdir_unknown_path_raises(accessor):
    with pytest.raises(FileNotFoundError):
        await readdir(accessor, spec("traces"))


@pytest.mark.asyncio
async def test_a_trace_listing_is_written_as_a_window(accessor):
    # The listing is the newest default_trace_limit traces; an older trace
    # that falls off it is still in Jaeger.
    with patch(
        "mirage.core.jaeger.fs.readdir.fetch_services",
        new_callable=AsyncMock,
        return_value=["checkout"],
    ):
        with patch(
            "mirage.core.jaeger.fs.readdir.fetch_traces",
            new_callable=AsyncMock,
            return_value={TRACE_A: {"resourceSpans": []}},
        ):
            listed = await readdir(accessor, spec("services/checkout/traces"))
    assert isinstance(listed, DirListing)
    assert listed.window is True
    assert listed.partial is False


def _batch(*ids):
    scope = {"spans": [{"traceId": i} for i in ids]}
    return {"result": {"resourceSpans": [{"scopeSpans": [scope]}]}}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "limit, returned", [(1, 1), (1, 2), (2, 0), (2, 1), (2, 2)]
)
async def test_walk_caps_trace_search_without_replacing_the_service_window(
    limit, returned
):
    root = "/j/services/checkout/traces"
    path = PathSpec.from_str_path(root)
    url = "http://localhost:16686/api/v3"
    traces = re.compile(rf"^{url}/traces\?.*$")
    one = _batch(TRACE_B, TRACE_B.upper())
    both = _batch("invalid", TRACE_B, TRACE_A, TRACE_B.upper())
    mount = JaegerVFS(JaegerConfig(default_trace_limit=5))
    with aioresponses() as api, Workspace({"/j": mount}) as ws:
        api.get(
            url + "/services", payload={"services": ["checkout"]}, repeat=True
        )
        api.get(traces, payload=(_batch(), one, both)[returned])
        api.get(traces, payload=both)
        limited, _ = await ws.dispatch("readdir", path, limit=limit)
        expected = [f"{root}/{TRACE_B}.json", f"{root}/{TRACE_A}.json"]
        assert limited == expected[: min(limit, returned)]
        if limited:
            assert (await ws.vfs.stat(limited[0])).size == len(
                json_bytes(one["result"])
            )
        complete, _ = await ws.dispatch("readdir", path)
        assert complete == expected
        depths = [
            call.kwargs["params"]["query.search_depth"]
            for (_, request), calls in api.requests.items()
            if request.path == "/api/v3/traces"
            for call in calls
        ]
        assert depths == [limit, 5]
