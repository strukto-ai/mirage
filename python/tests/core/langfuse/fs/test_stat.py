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

from mirage.core.langfuse.client import LangfuseClient
from mirage.core.langfuse.fs.stat import stat
from mirage.core.langfuse.transport import LangfuseApiError
from mirage.core.render.json import json_bytes
from mirage.types import ContentType, FileStat, FileType, PathSpec
from mirage.vfs.langfuse.config import LangfuseConfig
from mirage.vfs.langfuse.langfuse import LangfuseVFS
from mirage.workspace import Workspace
from tests.fixtures.vfs_io import vfs_over


@pytest.fixture
def client():
    config = LangfuseConfig(
        public_key="pk-test",
        secret_key="sk-test",
    )
    with patch("mirage.core.langfuse.client.Langfuse"):
        return LangfuseClient(config=config)


def _path(virtual: str) -> PathSpec:
    return PathSpec(
        vfs_path=virtual.lstrip("/"), virtual=virtual, directory=virtual
    )


async def mounted_stat(client: LangfuseClient, path: str) -> FileStat:
    """``path``'s stat through a mount, which lists its parent to hand
    the backend the row there.

    Args:
        client (LangfuseClient): the mount's client.
        path (str): the path below the mount.
    """
    ws = Workspace({"/lf/": vfs_over(LangfuseVFS, client)})
    try:
        row, _ = await ws.dispatch(
            "stat", PathSpec.from_str_path(f"/lf{path}")
        )
        return row
    finally:
        await ws.close()


def listed(fetch: str, rows: list[dict[str, object]] | str):
    return patch(
        f"mirage.core.langfuse.fs.readdir.{fetch}",
        new_callable=AsyncMock,
        return_value=rows,
    )


@pytest.mark.asyncio
async def test_stat_root(client):
    result = await stat(client, _path("/"))
    assert result.type == FileType.DIRECTORY
    assert result.name == "/"


@pytest.mark.asyncio
async def test_stat_traces_dir(client):
    result = await stat(client, _path("/traces"))
    assert result.type == FileType.DIRECTORY
    assert result.name == "traces"


@pytest.mark.asyncio
async def test_stat_trace_file(client):
    with listed("fetch_traces", [{"traceId": "abc"}]):
        result = await mounted_stat(client, "/traces/abc.json")
    assert result.content == ContentType.JSON
    assert result.name == "abc.json"


@pytest.mark.asyncio
async def test_stat_session_dir(client):
    with listed("fetch_sessions", ["sid1"]):
        result = await mounted_stat(client, "/sessions/sid1")
    assert result.type == FileType.DIRECTORY
    assert result.extra["session_id"] == "sid1"


@pytest.mark.asyncio
async def test_stat_prompt_version_file(client):
    with listed("fetch_prompts", [{"name": "summarize", "versions": [1]}]):
        result = await mounted_stat(client, "/prompts/summarize/1.json")
    assert result.content == ContentType.JSON
    assert result.name == "1.json"


@pytest.mark.asyncio
async def test_stat_dataset_items(client):
    with (
        listed("fetch_datasets", [{"name": "qa-eval"}]),
        listed("fetch_dataset_id", "ds-1"),
    ):
        result = await mounted_stat(client, "/datasets/qa-eval/items.jsonl")
    assert result.content == ContentType.TEXT
    assert result.name == "items.jsonl"
    assert result.size is None


@pytest.mark.asyncio
async def test_stat_dotfile_raises(client):
    with pytest.raises(FileNotFoundError):
        await stat(client, _path("/.hidden"))


@pytest.mark.asyncio
async def test_stat_dataset_runs_dir(client):
    with (
        listed("fetch_datasets", [{"name": "qa-eval"}]),
        listed("fetch_dataset_id", "ds-1"),
    ):
        result = await mounted_stat(client, "/datasets/qa-eval/runs")
    assert result.type == FileType.DIRECTORY
    assert result.name == "runs"


@pytest.mark.asyncio
async def test_stat_unlisted_trace_raises(client):
    # A recognizable path shape is not evidence the trace exists: an id
    # absent from the parent listing is asked of the API (the listing is
    # bounded), and the API's 404 is ENOENT, not a confident stat.
    with (
        listed("fetch_traces", [{"traceId": "present"}]),
        patch(
            "mirage.core.langfuse.fs.read.fetch_trace",
            new_callable=AsyncMock,
            side_effect=LangfuseApiError("nope", 404),
        ),
    ):
        with pytest.raises(FileNotFoundError):
            await mounted_stat(client, "/traces/absent.json")


@pytest.mark.asyncio
async def test_a_trace_is_dated_by_its_start_listed_or_fetched(client):
    """A listed trace takes its date from the listing; one the bounded
    listing left out takes it from the trace its stat fetches, by its
    latest root, as a listing would date it."""
    fetched = {
        "traceId": "old",
        "startTime": "2026-12-01T09:00:00Z",
        "observations": [
            {"startTime": "2026-12-01T09:30:00Z", "isRootObservation": True},
            {"startTime": "2026-12-01T09:40:00Z"},
        ],
    }
    with (
        listed(
            "fetch_traces",
            [{"traceId": "new", "startTime": "2026-12-16T11:08:30Z"}],
        ),
        patch(
            "mirage.core.langfuse.fs.read.fetch_trace",
            new_callable=AsyncMock,
            return_value=fetched,
        ),
    ):
        new = await mounted_stat(client, "/traces/new.json")
        old = await mounted_stat(client, "/traces/old.json")
    assert new.modified == "2026-12-16T11:08:30Z"
    assert old.modified == "2026-12-01T09:30:00Z"


@pytest.mark.asyncio
async def test_stat_unlisted_prompt_version_raises(client):
    with listed("fetch_prompts", [{"name": "summarize", "versions": [1]}]):
        with pytest.raises(FileNotFoundError):
            await mounted_stat(client, "/prompts/summarize/9.json")


@pytest.mark.asyncio
async def test_stat_finds_a_trace_the_bounded_listing_left_out():
    """read fetches a trace by id whatever the listing holds, so stat
    must too: the listing is one page of default_trace_limit traces."""
    config = LangfuseConfig(
        public_key="pk-test", secret_key="sk-test", default_trace_limit=1
    )
    with patch("mirage.core.langfuse.client.Langfuse"):
        client = LangfuseClient(config=config)
    trace = {"id": "t_old", "name": "chat"}
    with (
        listed("fetch_traces", [{"traceId": "t_new"}]),
        patch(
            "mirage.core.langfuse.fs.read.fetch_trace",
            new_callable=AsyncMock,
            return_value=trace,
        ) as fetch,
    ):
        shown = await mounted_stat(client, "/traces/t_new.json")
        fetch.assert_not_awaited()
        older = await mounted_stat(client, "/traces/t_old.json")
    assert shown.type == FileType.FILE and shown.size is None
    assert older.type == FileType.FILE
    assert older.content == ContentType.JSON
    assert older.size == len(json_bytes(trace))


@pytest.mark.asyncio
async def test_stat_of_a_trace_the_api_does_not_have_is_enoent(client):
    with (
        listed("fetch_traces", []),
        patch(
            "mirage.core.langfuse.fs.read.fetch_trace",
            new_callable=AsyncMock,
            side_effect=LangfuseApiError("nope", 404),
        ),
    ):
        with pytest.raises(FileNotFoundError):
            await mounted_stat(client, "/traces/gone.json")


@pytest.mark.asyncio
async def test_stat_refuses_another_sessions_trace(client):
    with (
        listed("fetch_sessions", ["s1"]),
        listed("fetch_traces", []),
        patch(
            "mirage.core.langfuse.fs.read.fetch_trace",
            new_callable=AsyncMock,
            return_value={"traceId": "t1", "sessionId": "s2"},
        ),
    ):
        with pytest.raises(FileNotFoundError):
            await mounted_stat(client, "/sessions/s1/t1.json")


@pytest.mark.asyncio
async def test_a_session_trace_is_dated_by_its_latest_root_in_that_session(
    client,
):
    """A trace with roots in two sessions is dated, under each session,
    by its latest root there: the roots that session's listing holds."""
    fetched = {
        "traceId": "t1",
        "sessionId": "s1",
        "startTime": "2026-12-01T09:00:00Z",
        "observations": [
            {
                "sessionId": "s2",
                "startTime": "2026-12-01T10:00:00Z",
                "isRootObservation": True,
            }
        ],
    }
    with (
        listed("fetch_sessions", ["s1", "s2"]),
        listed("fetch_traces", []),
        patch(
            "mirage.core.langfuse.fs.read.fetch_trace",
            new_callable=AsyncMock,
            return_value=fetched,
        ),
    ):
        first = await mounted_stat(client, "/sessions/s1/t1.json")
        second = await mounted_stat(client, "/sessions/s2/t1.json")
        whole = await mounted_stat(client, "/traces/t1.json")
    assert first.modified == "2026-12-01T09:00:00Z"
    assert second.modified == "2026-12-01T10:00:00Z"
    assert whole.modified == "2026-12-01T10:00:00Z"
