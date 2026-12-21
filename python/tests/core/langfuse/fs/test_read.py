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
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import pytest

from mirage.accessor.langfuse import LangfuseAccessor
from mirage.core.langfuse.client import LangfuseApiError
from mirage.core.langfuse.fs.read import first_lines, read, read_stream
from mirage.types import PathSpec
from mirage.vfs.langfuse.config import LangfuseConfig


@pytest.fixture
def accessor():
    config = LangfuseConfig(
        public_key="pk-test",
        secret_key="sk-test",
    )
    with patch("mirage.accessor.langfuse.Langfuse"):
        return LangfuseAccessor(config=config)


@pytest.mark.asyncio
async def test_read_trace(accessor):
    trace_data = {"id": "abc123", "name": "chat", "input": "hello"}
    with patch(
        "mirage.core.langfuse.fs.read.fetch_trace",
        new_callable=AsyncMock,
        return_value=trace_data,
    ):
        result = await read(
            accessor,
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
async def test_read_prompt_version(accessor):
    prompt_data = {"name": "summarize", "version": 1, "prompt": "Summarize:"}
    with patch(
        "mirage.core.langfuse.fs.read.fetch_prompt",
        new_callable=AsyncMock,
        return_value=prompt_data,
    ):
        result = await read(
            accessor,
            PathSpec(
                vfs_path="prompts/summarize/1.json",
                virtual="/prompts/summarize/1.json",
                directory="/prompts/summarize/1.json",
            ),
        )

    parsed = json.loads(result)
    assert parsed["name"] == "summarize"
    assert parsed["version"] == 1


def _item_page(page, total, *ids):
    return SimpleNamespace(
        meta=SimpleNamespace(page=page, total_pages=total),
        data=[SimpleNamespace(id=i) for i in ids],
    )


def _items():
    return PathSpec(
        vfs_path="datasets/qa/items.jsonl",
        virtual="/datasets/qa/items.jsonl",
        directory="/datasets/qa/items.jsonl",
    )


@pytest.mark.asyncio
async def test_dataset_items_stop_before_second_page_and_restart(accessor):
    start = _item_page(1, 2, "one", "two")
    end = _item_page(2, 2, "three")
    fetch = AsyncMock(side_effect=[start, start, end])
    accessor.api.dataset_items.list = fetch
    stream = read_stream(accessor, _items())
    assert (await anext(stream)).splitlines() == [
        b'{"id":"one"}',
        b'{"id":"two"}',
    ]
    await stream.aclose()
    assert fetch.await_count == 1
    raw = await read(accessor, _items())
    assert [json.loads(row)["id"] for row in raw.splitlines()] == [
        "one",
        "two",
        "three",
    ]
    assert [call.kwargs["page"] for call in fetch.await_args_list] == [1, 1, 2]


@pytest.mark.asyncio
async def test_dataset_head_only_requests_one_item(accessor):
    fetch = AsyncMock(return_value=_item_page(1, 101, "one"))
    accessor.api.dataset_items.list = fetch
    assert await first_lines(accessor, _items(), 1) == b'{"id":"one"}\n'
    assert await first_lines(accessor, _items(), 101) is None
    fetch.assert_awaited_once_with(page=1, limit=1, dataset_name="qa")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "second",
    [
        _item_page(1, 2, "a"),
        _item_page(2, 2),
        LangfuseApiError("unavailable", 503),
    ],
)
async def test_failed_dataset_page_is_not_eof(accessor, second):
    accessor.api.dataset_items.list = AsyncMock(
        side_effect=[_item_page(1, 2, "a"), second]
    )
    with pytest.raises(LangfuseApiError):
        await read(accessor, _items())


@pytest.mark.asyncio
async def test_empty_and_missing_dataset_are_distinct(accessor):
    accessor.api.dataset_items.list = AsyncMock(
        side_effect=[_item_page(1, 0), LangfuseApiError("missing", 404)]
    )
    assert await read(accessor, _items()) == b""
    with pytest.raises(FileNotFoundError):
        await read(accessor, _items())


@pytest.mark.asyncio
async def test_read_invalid_path_raises(accessor):
    with pytest.raises(FileNotFoundError):
        await read(
            accessor,
            PathSpec(
                vfs_path="not_a_valid_path",
                virtual="/not_a_valid_path",
                directory="/not_a_valid_path",
            ),
        )


@pytest.mark.asyncio
async def test_read_session_trace(accessor):
    trace_data = {"id": "tid1", "sessionId": "sid1"}
    with patch(
        "mirage.core.langfuse.fs.read.fetch_trace",
        new_callable=AsyncMock,
        return_value=trace_data,
    ):
        result = await read(
            accessor,
            PathSpec(
                vfs_path="sessions/sid1/tid1.json",
                virtual="/sessions/sid1/tid1.json",
                directory="/sessions/sid1/tid1.json",
            ),
        )

    parsed = json.loads(result)
    assert parsed["id"] == "tid1"


@pytest.mark.asyncio
async def test_dataset_run_stops_at_first_exact_name(accessor):
    accessor.api.datasets.get = AsyncMock(return_value=SimpleNamespace(id="d"))
    fetch = AsyncMock(
        side_effect=[
            SimpleNamespace(
                meta=SimpleNamespace(cursor=cursor),
                data=[SimpleNamespace(name=name)],
            )
            for cursor, name in [("next", "other"), ("unused", "run-a")]
        ]
    )
    accessor.api.experiments.list = fetch
    path = PathSpec.from_str_path(
        "/datasets/qa/runs/run-a.jsonl",
        vfs_path="datasets/qa/runs/run-a.jsonl",
    )
    assert await read(accessor, path) == b'{"name":"run-a"}\n'
    assert [call.kwargs["limit"] for call in fetch.await_args_list] == [1, 1]


@pytest.mark.asyncio
async def test_read_dataset_run_renders_jsonl(accessor):
    # The path ends in .jsonl, so it must be one compact JSON object per line
    # with a trailing newline, not an indented document.
    accessor.api.datasets.get = AsyncMock(return_value=SimpleNamespace(id="d"))
    fetch = AsyncMock(
        return_value=SimpleNamespace(
            meta=SimpleNamespace(cursor=None),
            data=[
                SimpleNamespace(name="run-b"),
                SimpleNamespace(name="run-a", metadata={}),
            ],
        )
    )
    accessor.api.experiments.list = fetch
    result = await read(
        accessor,
        PathSpec(
            vfs_path="datasets/qa-eval/runs/run-a.jsonl",
            virtual="/datasets/qa-eval/runs/run-a.jsonl",
            directory="/datasets/qa-eval/runs/run-a.jsonl",
        ),
    )

    accessor.api.datasets.get.assert_awaited_once_with("qa-eval")
    assert json.loads(fetch.await_args.kwargs["filter"])[0]["value"] == "run-a"
    text = result.decode()
    assert text.endswith("\n")
    assert text.count("\n") == 1
    assert json.loads(text)["name"] == "run-a"


@pytest.mark.asyncio
async def test_read_trace_not_found_is_enoent(accessor):
    # A 404 from the API is a missing file, not a leaked SDK error string.
    with patch(
        "mirage.core.langfuse.fs.read.fetch_trace",
        new_callable=AsyncMock,
        side_effect=LangfuseApiError("nope", 404),
    ):
        with pytest.raises(FileNotFoundError):
            await read(
                accessor,
                PathSpec(
                    vfs_path="traces/gone.json",
                    virtual="/traces/gone.json",
                    directory="/traces/gone.json",
                ),
            )


@pytest.mark.asyncio
async def test_read_trace_server_error_propagates(accessor):
    # Only 404 maps to ENOENT; a 500 must not be disguised as a missing file.
    with patch(
        "mirage.core.langfuse.fs.read.fetch_trace",
        new_callable=AsyncMock,
        side_effect=LangfuseApiError("boom", 500),
    ):
        with pytest.raises(LangfuseApiError):
            await read(
                accessor,
                PathSpec(
                    vfs_path="traces/tid1.json",
                    virtual="/traces/tid1.json",
                    directory="/traces/tid1.json",
                ),
            )


@pytest.mark.asyncio
async def test_read_refuses_another_sessions_trace(accessor):
    """sessions/<id>/<trace>.json names a trace of that session; the
    trace id alone would fetch any session's trace."""
    with patch(
        "mirage.core.langfuse.fs.read.fetch_trace",
        new_callable=AsyncMock,
        return_value={"id": "t1", "sessionId": "s2"},
    ):
        with pytest.raises(FileNotFoundError):
            await read(
                accessor,
                PathSpec(
                    vfs_path="sessions/s1/t1.json",
                    virtual="/sessions/s1/t1.json",
                    directory="/sessions/s1/t1.json",
                ),
            )
        own = await read(
            accessor,
            PathSpec(
                vfs_path="sessions/s2/t1.json",
                virtual="/sessions/s2/t1.json",
                directory="/sessions/s2/t1.json",
            ),
        )
    assert json.loads(own)["sessionId"] == "s2"


@pytest.mark.asyncio
async def test_read_session_trace_with_a_later_root_in_that_session(accessor):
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
                accessor,
                PathSpec(
                    vfs_path=f"sessions/{session}/t1.json",
                    virtual=f"/sessions/{session}/t1.json",
                    directory=f"/sessions/{session}/t1.json",
                ),
            )
            assert json.loads(own)["traceId"] == "t1"
        with pytest.raises(FileNotFoundError):
            await read(
                accessor,
                PathSpec(
                    vfs_path="sessions/s3/t1.json",
                    virtual="/sessions/s3/t1.json",
                    directory="/sessions/s3/t1.json",
                ),
            )
