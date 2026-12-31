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

from mirage import Workspace
from mirage.core.langfuse.fs.readdir import latest_start, readdir
from mirage.core.render.json import jsonl_bytes
from mirage.types import DirListing, PathSpec
from mirage.vfs.langfuse.langfuse import LangfuseVFS
from tests.fixtures.langfuse_api import (
    DATASET_ITEMS,
    DATASETS,
    EXPERIMENTS,
    OBSERVATIONS,
    LangfuseApi,
    langfuse,
    page,
    rows,
)
from tests.fixtures.vfs_io import vfs_over


def _names(listed):
    rows = listed.entries if isinstance(listed, DirListing) else listed
    return [row.name for row in rows]


@pytest.fixture
def api() -> LangfuseApi:
    return LangfuseApi()


@pytest.fixture
def client(api):
    client, _ = langfuse()
    client.transport = api
    return client


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "config",
    [
        {"default_trace_limit": 2},
        {"default_from_timestamp": "2026-01-01T00:00:00Z"},
    ],
)
async def test_partial_trace_page_serves_child_stats_without_refetch(config):
    client, _ = langfuse(**config)
    ws = Workspace({"/lf/": vfs_over(LangfuseVFS, client)})
    parent = PathSpec.from_str_path("/lf/traces")
    with patch(
        "mirage.core.langfuse.fs.readdir.fetch_traces",
        new_callable=AsyncMock,
        return_value=[{"traceId": "t1"}, {"traceId": "t2"}],
    ) as fetch:
        paths, _ = await ws.dispatch("readdir", parent)
        for path in paths:
            await ws.dispatch("stat", PathSpec.from_str_path(path))
        assert fetch.await_count == 1
        # A new directory read must still refresh the bounded page.
        await ws.dispatch("readdir", parent)
        assert fetch.await_count == 2
    await ws.close()


@pytest.mark.asyncio
async def test_workspace_long_listing_fetches_a_full_trace_page_once():
    client, _ = langfuse(default_trace_limit=2)
    ws = Workspace({"/nested/lf/": vfs_over(LangfuseVFS, client)})
    try:
        with patch(
            "mirage.core.langfuse.fs.readdir.fetch_traces",
            new_callable=AsyncMock,
            return_value=[{"traceId": "t1"}, {"traceId": "t2"}],
        ) as fetch:
            result = await ws.shell("ls -l /nested/lf/traces")
            assert result.exit_code == 0
            assert "t1.json" in await result.stdout_str()
            assert "t2.json" in await result.stdout_str()
            assert fetch.await_count == 1
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_readdir_root(client):
    result = await readdir(
        client, PathSpec(vfs_path="", virtual="/", directory="/")
    )
    assert _names(result) == ["traces", "sessions", "prompts", "datasets"]


@pytest.mark.asyncio
async def test_readdir_traces(client):
    with patch(
        "mirage.core.langfuse.fs.readdir.fetch_traces",
        new_callable=AsyncMock,
        return_value=[
            {"traceId": "abc123", "name": "chat"},
            {"traceId": "def456", "name": "search"},
        ],
    ):
        result = await readdir(
            client,
            PathSpec(
                vfs_path="traces", virtual="/traces", directory="/traces"
            ),
        )

    assert "abc123.json" in _names(result)
    assert "def456.json" in _names(result)


def test_latest_start_compares_instants_not_text():
    """A serializer writes one start with a fraction and one without;
    compared as text, ``Z`` sorts after ``.`` and picks the earlier."""
    assert (
        latest_start(
            [
                {"startTime": "2026-12-16T00:00:00Z"},
                {"startTime": "2026-12-16T00:00:00.100000Z"},
            ]
        )
        == "2026-12-16T00:00:00.100000Z"
    )
    assert (
        latest_start(
            [
                {"startTime": "2026-12-16T01:00:00+01:00"},
                {"startTime": "2026-12-16T00:00:00.000Z"},
                {"startTime": "not a time"},
                {},
            ]
        )
        == "2026-12-16T01:00:00+01:00"
    )
    assert latest_start([{}]) is None


@pytest.mark.asyncio
async def test_a_trace_is_dated_by_the_start_of_its_latest_root(
    client,
):
    """``ls -lt`` and ``find -newermt`` read a trace's time from the
    listing, which carries each root observation's start; the latest
    root dates it, the one a listing holds whenever it holds the trace."""
    with patch(
        "mirage.core.langfuse.fs.readdir.fetch_traces",
        new_callable=AsyncMock,
        return_value=[
            {"traceId": "abc123", "startTime": "2026-12-16T11:09:00Z"},
            {"traceId": "abc123", "startTime": "2026-12-16T11:08:30Z"},
            {"traceId": "abc123"},
            {"traceId": "def456"},
        ],
    ):
        result = await readdir(
            client,
            PathSpec(
                vfs_path="traces", virtual="/traces", directory="/traces"
            ),
        )
    rows = result.entries if isinstance(result, DirListing) else result
    assert [(row.name, row.modified) for row in rows] == [
        ("abc123.json", "2026-12-16T11:09:00Z"),
        ("def456.json", None),
    ]


@pytest.mark.asyncio
async def test_readdir_sessions(client):
    with patch(
        "mirage.core.langfuse.fs.readdir.fetch_sessions",
        new_callable=AsyncMock,
        return_value=["session-1", "session-2"],
    ):
        result = await readdir(
            client,
            PathSpec(
                vfs_path="sessions", virtual="/sessions", directory="/sessions"
            ),
        )

    assert "session-1" in _names(result)
    assert "session-2" in _names(result)


@pytest.mark.asyncio
async def test_readdir_prompts(client):
    with patch(
        "mirage.core.langfuse.fs.readdir.fetch_prompts",
        new_callable=AsyncMock,
        return_value=[
            {"name": "summarize", "versions": [1]},
            {"name": "translate", "versions": [1]},
        ],
    ):
        result = await readdir(
            client,
            PathSpec(
                vfs_path="prompts", virtual="/prompts", directory="/prompts"
            ),
        )

    assert "summarize" in _names(result)
    assert "translate" in _names(result)


@pytest.mark.asyncio
async def test_readdir_datasets(client):
    with patch(
        "mirage.core.langfuse.fs.readdir.fetch_datasets",
        new_callable=AsyncMock,
        return_value=[{"name": "qa-eval"}, {"name": "chat-eval"}],
    ):
        result = await readdir(
            client,
            PathSpec(
                vfs_path="datasets", virtual="/datasets", directory="/datasets"
            ),
        )

    assert "qa-eval" in _names(result)
    assert "chat-eval" in _names(result)


@pytest.mark.asyncio
async def test_readdir_dataset_contents(client, api):
    with patch(
        "mirage.core.langfuse.fs.readdir.fetch_dataset_id",
        new_callable=AsyncMock,
        return_value="ds-1",
    ):
        result = await readdir(
            client,
            PathSpec(
                vfs_path="datasets/qa-eval",
                virtual="/datasets/qa-eval",
                directory="/datasets/qa-eval",
            ),
        )
    assert _names(result) == ["items.jsonl", "runs"]
    assert result[0].size is None
    assert api.calls == []


@pytest.mark.asyncio
async def test_readdir_dataset_runs_sized(client):
    runs = [{"name": "run-a", "metadata": {"k": "v"}}, {"name": "run-b"}]
    with patch(
        "mirage.core.langfuse.fs.readdir.fetch_dataset_runs",
        new_callable=AsyncMock,
        return_value=runs,
    ):
        listed = await readdir(
            client,
            PathSpec(
                vfs_path="datasets/qa-eval/runs",
                virtual="/datasets/qa-eval/runs",
                directory="/datasets/qa-eval/runs",
            ),
        )
    assert listed.entries[0].name == "run-a.jsonl"
    assert listed.entries[0].size == len(jsonl_bytes([runs[0]]))


@pytest.mark.asyncio
async def test_readdir_dotfile_raises(client):
    with pytest.raises(FileNotFoundError):
        await readdir(
            client,
            PathSpec(
                vfs_path=".hidden", virtual="/.hidden", directory="/.hidden"
            ),
        )


@pytest.mark.asyncio
async def test_readdir_dotfile_nested_raises(client):
    with pytest.raises(FileNotFoundError):
        await readdir(
            client,
            PathSpec(
                vfs_path="traces/.DS_Store",
                virtual="/traces/.DS_Store",
                directory="/traces/.DS_Store",
            ),
        )


@pytest.mark.asyncio
async def test_readdir_prompt_versions(client):
    # PromptMeta carries every version in a `versions` array; a scalar
    # `version` read would collapse the directory to a single 0.json.
    with patch(
        "mirage.core.langfuse.fs.readdir.fetch_prompts",
        new_callable=AsyncMock,
        return_value=[
            {"name": "summarize", "versions": [2, 1, 10]},
            {"name": "translate", "versions": [1]},
        ],
    ):
        result = await readdir(
            client,
            PathSpec(
                vfs_path="prompts/summarize",
                virtual="/prompts/summarize",
                directory="/prompts/summarize",
            ),
        )

    assert _names(result) == ["1.json", "2.json", "10.json"]


@pytest.mark.asyncio
async def test_readdir_traces_applies_no_window_by_default(client):
    # An implicit rolling window would hide traces that read() serves, so an
    # unset default_from_timestamp must not narrow the listing.
    fake = AsyncMock(return_value=[{"traceId": "old-trace"}])
    with patch("mirage.core.langfuse.fs.readdir.fetch_traces", fake):
        result = await readdir(
            client,
            PathSpec(
                vfs_path="traces", virtual="/traces", directory="/traces"
            ),
        )

    assert _names(result) == ["old-trace.json"]
    assert fake.await_args.kwargs["from_timestamp"] is None


@pytest.mark.asyncio
async def test_readdir_traces_passes_explicit_window():
    windowed, _ = langfuse(default_from_timestamp="2026-01-01T00:00:00Z")
    fake = AsyncMock(return_value=[])
    with patch("mirage.core.langfuse.fs.readdir.fetch_traces", fake):
        await readdir(
            windowed,
            PathSpec(
                vfs_path="traces", virtual="/traces", directory="/traces"
            ),
        )

    assert fake.await_args.kwargs["from_timestamp"] == "2026-01-01T00:00:00Z"


async def _list_traces_dir(client, traces):
    with patch(
        "mirage.core.langfuse.fs.readdir.fetch_traces",
        new_callable=AsyncMock,
        return_value=traces,
    ):
        return await readdir(
            client,
            PathSpec(
                vfs_path="traces", virtual="/traces", directory="/traces"
            ),
        )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "knobs",
    [
        {"default_trace_limit": 2},
        {"default_from_timestamp": "2026-01-01T00:00:00Z"},
    ],
    ids=["full page", "time window"],
)
async def test_a_bounded_trace_listing_is_not_cached_as_the_directory(knobs):
    """A full page or a set window leaves older traces out, so the
    listing must not become the index's proof that they are absent."""
    client, _ = langfuse(**knobs)
    traces = [{"traceId": "t1"}, {"traceId": "t2"}]
    result = await _list_traces_dir(client, traces)
    assert _names(result) == ["t1.json", "t2.json"]
    assert result.partial is True


@pytest.mark.asyncio
async def test_a_trace_listing_short_of_the_limit_is_not_the_directory():
    """A trace whose root observation never arrived is absent from any
    page, so even a short listing cannot prove a trace missing."""
    client, _ = langfuse(default_trace_limit=3)
    result = await _list_traces_dir(
        client, [{"traceId": "t1"}, {"traceId": "t2"}]
    )
    assert result.partial is True


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path, fetch, rows",
    [
        ("/sessions", "fetch_sessions", ["session-1"]),
        ("/datasets/qa-eval/runs", "fetch_dataset_runs", [{"name": "run-a"}]),
    ],
)
async def test_a_single_page_listing_is_written_as_a_window(
    client, path, fetch, rows
):
    # Each of these is one page of the newest entries: an older one that
    # drops off the page has not been deleted.
    with patch(
        f"mirage.core.langfuse.fs.readdir.{fetch}",
        new_callable=AsyncMock,
        return_value=rows,
    ):
        listed = await readdir(
            client,
            PathSpec(vfs_path=path.lstrip("/"), virtual=path, directory=path),
        )
    assert listed.window is True


@pytest.mark.asyncio
@pytest.mark.parametrize("kind", ["datasets", "prompts"])
async def test_numbered_listings_respect_walk_budget(client, api, kind):
    first, last = page(1, 2, {"name": "one"}), page(2, 2, {"name": "two"})
    endpoint = f"/api/public/v2/{kind}"
    api.replies[endpoint] = [first, first, last]
    path = PathSpec(vfs_path=kind, virtual="/" + kind, directory="/" + kind)
    limited = await readdir(client, path, limit=1)
    assert limited.partial and _names(limited) == ["one"]
    assert [query["limit"] for query in api.queries(endpoint)] == [1]
    complete = await readdir(client, path)
    assert _names(complete) == ["one", "two"]
    assert not complete.partial and not complete.window
    assert [query["page"] for query in api.queries(endpoint)] == [1, 1, 2]


@pytest.mark.asyncio
@pytest.mark.parametrize("hidden", [False, True])
async def test_run_walk_budget_counts_visible_files_and_leaves_the_rest(
    client, api, hidden
):
    names = [".hidden", "one", "two"] if hidden else ["one", "two"]

    def experiments(query):
        index = int(query.get("cursor", 0))
        following = str(index + 1) if index + 1 < len(names) else None
        return rows({"name": names[index]}, cursor=following)

    api.replies[f"{DATASETS}/qa"] = {"id": "d"}
    api.replies[EXPERIMENTS] = experiments
    with Workspace({"/lf/": vfs_over(LangfuseVFS, client)}) as ws:
        root = "/lf/datasets/qa/runs"
        path = PathSpec.from_str_path(root)
        limited, _ = await ws.dispatch("readdir", path, limit=1)
        assert limited == [root + "/one.jsonl"]
        asked = [
            (q.get("cursor"), q["limit"]) for q in api.queries(EXPERIMENTS)
        ]
        assert asked == ([(None, 1), ("1", 1)] if hidden else [(None, 1)])
        api.calls.clear()
        complete, _ = await ws.dispatch("readdir", path)
        assert complete == [root + "/one.jsonl", root + "/two.jsonl"]
        assert [q.get("cursor") for q in api.queries(EXPERIMENTS)] == (
            [None, "1", "2"] if hidden else [None, "1"]
        )


@pytest.mark.asyncio
async def test_dataset_prefix_does_not_cache_an_incomplete_file(client, api):
    api.replies[f"{DATASETS}/qa"] = {"id": "d"}
    api.replies[DATASET_ITEMS] = [
        page(number, 2, {"id": number}) for number in (1, 1, 2)
    ]
    ws = Workspace({"/lf/": vfs_over(LangfuseVFS, client)})
    try:
        file = "/lf/datasets/qa/items.jsonl"
        prefix = await ws.shell(f"head -n 1 {file}")
        assert await prefix.stdout_str() == '{"id":1}\n'
        assert [q["limit"] for q in api.queries(DATASET_ITEMS)] == [1]
        result = await ws.shell(f"cat {file}")
        assert await result.stdout_str() == '{"id":1}\n{"id":2}\n'
        assert [q["page"] for q in api.queries(DATASET_ITEMS)] == [1, 1, 2]
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "folder,field,suffix",
    [
        ("traces", "traceId", ".json"),
        ("sessions/s", "traceId", ".json"),
        ("sessions", "sessionId", ""),
    ],
)
async def test_root_walk_counts_distinct_visible_names(folder, field, suffix):
    client, api = langfuse(default_trace_limit=5)
    names = ["one", "one", ".hidden", "two", "three", "past"]

    def observations(query):
        start = int(query.get("cursor", 0))
        end = start + query["limit"]
        return rows(
            *({field: name} for name in names[start:end]), cursor=str(end)
        )

    def asked() -> list[tuple[str | None, int]]:
        return [
            (q.get("cursor"), q["limit"]) for q in api.queries(OBSERVATIONS)
        ]

    api.replies[OBSERVATIONS] = observations
    with Workspace({"/lf/": vfs_over(LangfuseVFS, client)}) as ws:
        root = "/lf/" + folder
        path = PathSpec.from_str_path(root)
        found = [root + "/" + n + suffix for n in ("one", "two", "three")]
        limited, _ = await ws.dispatch("readdir", path, limit=2)
        assert limited == found[:2]
        assert asked() == [(None, 2), ("2", 3)]
        api.calls.clear()
        complete, _ = await ws.dispatch("readdir", path)
        assert complete == found
        assert asked() == [(None, 5)]
