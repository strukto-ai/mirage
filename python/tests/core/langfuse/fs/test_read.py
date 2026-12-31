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
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest

from mirage.core.langfuse.errors import LangfuseApiError
from mirage.core.langfuse.fs.read import first_lines, read, read_stream
from mirage.types import PathSpec
from tests.fixtures.langfuse_api import (
    DATASET_ITEMS,
    DATASETS,
    EXPERIMENTS,
    LangfuseApi,
    langfuse,
    page,
    rows,
)


@pytest.fixture
def api() -> LangfuseApi:
    return LangfuseApi()


@pytest.fixture
def client(api):
    client, _ = langfuse()
    client.transport = api
    return client


@pytest.mark.asyncio
async def test_read_trace(client):
    trace_data = {"id": "abc123", "name": "chat", "input": "hello"}
    with patch(
        "mirage.core.langfuse.fs.read.fetch_trace",
        new_callable=AsyncMock,
        return_value=trace_data,
    ):
        result = await read(
            client,
            PathSpec(
                vfs_path="traces/abc123.json",
                virtual="/traces/abc123.json",
                directory="/traces/abc123.json",
            ),
        )

    parsed = json.loads(result)
    assert parsed["id"] == "abc123"
    assert parsed["name"] == "chat"


@pytest.mark.asyncio
async def test_read_prompt_version(client):
    prompt_data = {"name": "summarize", "version": 1, "prompt": "Summarize:"}
    with patch(
        "mirage.core.langfuse.fs.read.fetch_prompt",
        new_callable=AsyncMock,
        return_value=prompt_data,
    ):
        result = await read(
            client,
            PathSpec(
                vfs_path="prompts/summarize/1.json",
                virtual="/prompts/summarize/1.json",
                directory="/prompts/summarize/1.json",
            ),
        )

    parsed = json.loads(result)
    assert parsed["name"] == "summarize"
    assert parsed["version"] == 1


def _item_page(number: int, total: int, *ids: str) -> dict[str, Any]:
    return page(number, total, *({"id": one} for one in ids))


def _items():
    return PathSpec(
        vfs_path="datasets/qa/items.jsonl",
        virtual="/datasets/qa/items.jsonl",
        directory="/datasets/qa/items.jsonl",
    )


@pytest.mark.asyncio
async def test_dataset_items_stop_before_second_page_and_restart(client, api):
    start = _item_page(1, 2, "one", "two")
    api.replies[DATASET_ITEMS] = [start, start, _item_page(2, 2, "three")]
    stream = read_stream(client, _items())
    assert (await anext(stream)).splitlines() == [
        b'{"id":"one"}',
        b'{"id":"two"}',
    ]
    await stream.aclose()
    assert len(api.calls) == 1
    raw = await read(client, _items())
    assert [json.loads(row)["id"] for row in raw.splitlines()] == [
        "one",
        "two",
        "three",
    ]
    assert [q["page"] for q in api.queries(DATASET_ITEMS)] == [1, 1, 2]


@pytest.mark.asyncio
async def test_dataset_head_only_requests_one_item(client, api):
    api.replies[DATASET_ITEMS] = _item_page(1, 101, "one")
    assert await first_lines(client, _items(), 1) == b'{"id":"one"}\n'
    assert await first_lines(client, _items(), 101) is None
    assert api.calls == [
        (DATASET_ITEMS, {"page": 1, "limit": 1, "datasetName": "qa"})
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "second",
    [
        _item_page(1, 2, "a"),
        _item_page(2, 2),
        {"data": [{"id": "b"}], "meta": {"page": 2}},
        LangfuseApiError("unavailable", 503),
    ],
)
async def test_failed_dataset_page_is_not_eof(client, api, second):
    api.replies[DATASET_ITEMS] = [_item_page(1, 2, "a"), second]
    with pytest.raises(LangfuseApiError):
        await read(client, _items())


@pytest.mark.asyncio
async def test_empty_and_missing_dataset_are_distinct(client, api):
    api.replies[DATASET_ITEMS] = [
        _item_page(1, 0),
        LangfuseApiError("missing", 404),
    ]
    assert await read(client, _items()) == b""
    with pytest.raises(FileNotFoundError):
        await read(client, _items())


@pytest.mark.asyncio
async def test_read_invalid_path_raises(client):
    with pytest.raises(FileNotFoundError):
        await read(
            client,
            PathSpec(
                vfs_path="not_a_valid_path",
                virtual="/not_a_valid_path",
                directory="/not_a_valid_path",
            ),
        )


@pytest.mark.asyncio
async def test_read_session_trace(client):
    trace_data = {"id": "tid1", "sessionId": "sid1"}
    with patch(
        "mirage.core.langfuse.fs.read.fetch_trace",
        new_callable=AsyncMock,
        return_value=trace_data,
    ):
        result = await read(
            client,
            PathSpec(
                vfs_path="sessions/sid1/tid1.json",
                virtual="/sessions/sid1/tid1.json",
                directory="/sessions/sid1/tid1.json",
            ),
        )

    parsed = json.loads(result)
    assert parsed["id"] == "tid1"


@pytest.mark.asyncio
async def test_dataset_run_stops_at_first_exact_name(client, api):
    api.replies[f"{DATASETS}/qa"] = {"id": "d"}
    api.replies[EXPERIMENTS] = [
        rows({"name": "other"}, cursor="next"),
        rows({"name": "run-a"}, cursor="unused"),
    ]
    path = PathSpec.from_str_path(
        "/datasets/qa/runs/run-a.jsonl",
        vfs_path="datasets/qa/runs/run-a.jsonl",
    )
    assert await read(client, path) == b'{"name":"run-a"}\n'
    assert [q["limit"] for q in api.queries(EXPERIMENTS)] == [1, 1]


@pytest.mark.asyncio
async def test_read_dataset_run_renders_jsonl(client, api):
    # The path ends in .jsonl, so it must be one compact JSON object per line
    # with a trailing newline, not an indented document.
    api.replies[f"{DATASETS}/qa-eval"] = {"id": "d"}
    api.replies[EXPERIMENTS] = rows(
        {"name": "run-b"}, {"name": "run-a", "metadata": {}}
    )
    result = await read(
        client,
        PathSpec(
            vfs_path="datasets/qa-eval/runs/run-a.jsonl",
            virtual="/datasets/qa-eval/runs/run-a.jsonl",
            directory="/datasets/qa-eval/runs/run-a.jsonl",
        ),
    )

    [query] = api.queries(EXPERIMENTS)
    assert query["datasetId"] == "d"
    assert json.loads(query["filter"])[0]["value"] == "run-a"
    text = result.decode()
    assert text.endswith("\n")
    assert text.count("\n") == 1
    assert json.loads(text)["name"] == "run-a"


@pytest.mark.asyncio
async def test_read_trace_not_found_is_enoent(client):
    # A 404 from the API is a missing file, not a leaked error string.
    with patch(
        "mirage.core.langfuse.fs.read.fetch_trace",
        new_callable=AsyncMock,
        side_effect=LangfuseApiError("nope", 404),
    ):
        with pytest.raises(FileNotFoundError):
            await read(
                client,
                PathSpec(
                    vfs_path="traces/gone.json",
                    virtual="/traces/gone.json",
                    directory="/traces/gone.json",
                ),
            )


@pytest.mark.asyncio
async def test_read_trace_server_error_propagates(client):
    # Only 404 maps to ENOENT; a 500 must not be disguised as a missing file.
    with patch(
        "mirage.core.langfuse.fs.read.fetch_trace",
        new_callable=AsyncMock,
        side_effect=LangfuseApiError("boom", 500),
    ):
        with pytest.raises(LangfuseApiError):
            await read(
                client,
                PathSpec(
                    vfs_path="traces/tid1.json",
                    virtual="/traces/tid1.json",
                    directory="/traces/tid1.json",
                ),
            )


@pytest.mark.asyncio
async def test_read_refuses_another_sessions_trace(client):
    """sessions/<id>/<trace>.json names a trace of that session; the
    trace id alone would fetch any session's trace."""
    with patch(
        "mirage.core.langfuse.fs.read.fetch_trace",
        new_callable=AsyncMock,
        return_value={"id": "t1", "sessionId": "s2"},
    ):
        with pytest.raises(FileNotFoundError):
            await read(
                client,
                PathSpec(
                    vfs_path="sessions/s1/t1.json",
                    virtual="/sessions/s1/t1.json",
                    directory="/sessions/s1/t1.json",
                ),
            )
        own = await read(
            client,
            PathSpec(
                vfs_path="sessions/s2/t1.json",
                virtual="/sessions/s2/t1.json",
                directory="/sessions/s2/t1.json",
            ),
        )
    assert json.loads(own)["sessionId"] == "s2"


@pytest.mark.asyncio
async def test_read_session_trace_with_a_later_root_in_that_session(client):
    """A trace is listed under every session one of its root
    observations names, so each of those paths must open."""
    trace = {
        "traceId": "t1",
        "sessionId": "s1",
        "isRootObservation": True,
        "observations": [
            {"id": "late", "isRootObservation": True, "sessionId": "s2"},
            {"id": "leaf", "sessionId": "s3"},
        ],
    }
    with patch(
        "mirage.core.langfuse.fs.read.fetch_trace",
        new_callable=AsyncMock,
        return_value=trace,
    ):
        for session in ("s1", "s2"):
            own = await read(
                client,
                PathSpec(
                    vfs_path=f"sessions/{session}/t1.json",
                    virtual=f"/sessions/{session}/t1.json",
                    directory=f"/sessions/{session}/t1.json",
                ),
            )
            assert json.loads(own)["traceId"] == "t1"
        with pytest.raises(FileNotFoundError):
            await read(
                client,
                PathSpec(
                    vfs_path="sessions/s3/t1.json",
                    virtual="/sessions/s3/t1.json",
                    directory="/sessions/s3/t1.json",
                ),
            )
