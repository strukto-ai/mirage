import logging
from collections.abc import AsyncGenerator
from unittest.mock import AsyncMock

import pytest

from mirage import MountMode, Workspace
from mirage.core.wandb.errors import WandbAPIError
from mirage.core.wandb.queries import RUN, RUN_CONFIG_SUMMARY
from mirage.core.wandb.types import RunVariables
from mirage.io.errors import MemoryExhausted
from mirage.io.memory import MemoryBudget, run_with_memory
from mirage.policy.builtin.output_cap import ALL_COMMANDS
from mirage.types import ContentType, Limit, PathSpec
from mirage.vfs.wandb import WandbConfig, WandbVFS


def _path(key: str) -> PathSpec:
    return PathSpec.from_str_path("/wandb/" + key, vfs_path=key)


def test_only_batch_whole_metadata_files_from_one_run() -> None:
    vfs = WandbVFS(WandbConfig(entities=["lab", "other"]))
    config = _path("lab/project/run/config.json")
    summary = _path("lab/project/run/summary.json")
    assert vfs.read_many([config]) is None
    assert vfs.read_many([config, config]) is None
    assert vfs.read_many([config, summary], first_lines=0) is None
    assert vfs.read_many([config, summary], first_lines=1) is None
    assert vfs.read_many([config, summary], last_lines=1) is None
    assert vfs.read_many([config, summary], inline_bytes=0) is None
    for key in (
        "other/project/run/summary.json",
        "lab/another/run/summary.json",
        "lab/project/run-2/summary.json",
        "lab/project/run/files/summary.json",
        "lab/project/run/history.jsonl",
    ):
        assert vfs.read_many([config, _path(key)]) is None


@pytest.mark.asyncio
async def test_batch_only_holds_whole_files_that_fit() -> None:
    vfs = WandbVFS(WandbConfig(entities=["lab"]))
    request = AsyncMock(
        return_value={
            "project": {
                "run": {"name": "run", "config": "{}", "summaryMetrics": "{}"}
            }
        }
    )
    vfs.accessor.client.request = request
    config = _path("lab/project/run/config.json")
    summary = _path("lab/project/run/summary.json")
    batch = vfs.read_many([config, summary], inline_bytes=3)
    assert batch is not None
    request.assert_not_awaited()
    rows = [row async for row in batch]
    assert [(row.path, row.data) for row in rows] == [(config, b"{}")]
    assert rows[0].stat.content == ContentType.JSON
    request.assert_awaited_once_with(
        RUN_CONFIG_SUMMARY,
        {"entity": "lab", "project": "project", "run": "run"},
    )


@pytest.mark.asyncio
async def test_a_large_run_file_leaves_room_for_smaller_files() -> None:
    vfs = WandbVFS(WandbConfig(entities=["lab"]))
    request = AsyncMock(
        return_value={
            "project": {
                "run": {"name": "run", "summaryMetrics": "{}", "config": "{}"}
            }
        }
    )
    vfs.accessor.client.request = request
    paths = [
        _path("lab/project/run/" + name)
        for name in ("run.json", "summary.json", "config.json")
    ]
    batch = vfs.read_many(paths, inline_bytes=2)
    assert batch is not None
    assert [(row.path, row.data) async for row in batch] == [(paths[1], b"{}")]
    request.assert_awaited_once_with(
        RUN,
        {
            "entity": "lab",
            "project": "project",
            "run": "run",
            "config": True,
            "summary": True,
        },
    )


@pytest.mark.asyncio
async def test_a_failed_batch_preserves_individual_reads(
    caplog: pytest.LogCaptureFixture,
) -> None:
    vfs = WandbVFS(WandbConfig(entities=["lab"]))
    vfs.accessor.client.request = AsyncMock(
        side_effect=[
            WandbAPIError("sensitive-response"),
            {"project": {"run": {"name": "run"}}},
            {"project": {"run": {"name": "run", "config": "{}"}}},
            {"project": {"run": {"name": "run", "summaryMetrics": "{}"}}},
        ]
    )
    ws = Workspace({"/wandb": vfs})
    try:
        name = "mirage.core.wandb.fs.read"
        with caplog.at_level(logging.DEBUG, logger=name):
            result = await ws.shell(
                "cat /wandb/lab/project/run/config.json"
                " /wandb/lab/project/run/summary.json"
            )
        assert result.exit_code == 0 and result.stdout == b"{}{}"
        assert [
            (record.levelno, record.message)
            for record in caplog.records
            if record.name == name
        ] == [
            (
                logging.DEBUG,
                "W&B batch left to individual reads: WandbAPIError",
            )
        ]
        assert "sensitive-response" not in caplog.text
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_mount_scopes_and_indexes_are_isolated() -> None:
    first = WandbVFS(WandbConfig(entities=["lab", "lab"]))
    second = WandbVFS(WandbConfig(entities=["other"]))
    first.accessor.client.request = AsyncMock()
    second.accessor.client.request = AsyncMock()
    workspaces = [Workspace({"/wandb": vfs}) for vfs in [first, second]]
    try:
        for ws, entity, excluded in zip(
            workspaces, ["lab", "other"], ["other", "lab"]
        ):
            result = await ws.shell("ls /wandb")
            assert result.exit_code == 0
            assert result.stdout.decode().split() == [entity]
            assert (await ws.shell(f"ls /wandb/{excluded}")).exit_code != 0
        first.accessor.client.request.assert_not_awaited()
        second.accessor.client.request.assert_not_awaited()
    finally:
        for ws in workspaces:
            await ws.close()


@pytest.mark.asyncio
async def test_write_workspace_cannot_mutate_wandb_or_invoke_a_wandb_cli() -> (
    None
):
    vfs = WandbVFS(WandbConfig(entities=["lab"]))
    vfs.accessor.client.request = AsyncMock()
    ws = Workspace({"/wandb": vfs}, mode=MountMode.WRITE)
    try:
        for command in [
            "echo bad > /wandb/lab/project/run/summary.json",
            "mkdir /wandb/lab/new-project",
            "type -t wandb",
        ]:
            assert (await ws.shell(command)).exit_code != 0
        vfs.accessor.client.request.assert_not_awaited()
    finally:
        await ws.close()


async def _project_page(query: str, variables: dict) -> dict:
    n = int(variables["cursor"] or 0)
    return {
        "models": {
            "edges": [{"node": {"name": f"p{n}"}}],
            "pageInfo": {"endCursor": str(n + 1), "hasNextPage": True},
        }
    }


# find hands its listing the walk's limit, so an entity's projects are
# paged no further than one past what the walk can keep.
@pytest.mark.asyncio
async def test_find_pages_projects_no_further_than_its_walk_limit() -> None:
    vfs = WandbVFS(WandbConfig(entities=["lab"], page_size=1))
    vfs.accessor.client.request = AsyncMock(side_effect=_project_page)
    limits = {ALL_COMMANDS: Limit(walk_limit=2)}
    ws = Workspace({"/wandb": (vfs, MountMode.READ, limits)})
    try:
        await ws.shell("find /wandb/lab -maxdepth 1")
        assert vfs.accessor.client.request.await_count == 3
    finally:
        await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("size", "last", "n"), [(100, 0, 2), (100, 99999, 1), (1, 99999, 1)]
)
async def test_head_bounds_a_preview_to_the_snapshot_and_requested_lines(
    size: int,
    last: int,
    n: int,
) -> None:
    vfs = WandbVFS(WandbConfig(entities=["lab"], page_size=size, max_pages=1))
    history = _path("lab/project/run/history.jsonl")
    run = {
        "historyKeys": {"lastStep": last},
        "history": ['{"_step":0}', '{"_step":1}'],
    }
    request = AsyncMock(return_value={"project": {"run": run}})
    vfs.accessor.client.request = request
    assert await vfs.first_lines(_path("lab/project/run/run.json"), 1) is None
    assert await vfs.first_lines(history, size + 1) is None
    assert await vfs.first_lines(history, n) == b'{"_step":0}\n'
    request.assert_awaited_once()
    query, params = request.call_args.args
    assert "query HistoryStart" in query
    assert params["minStep"] == 0
    assert params["maxStep"] == params["pageSize"] == 2


@pytest.mark.asyncio
async def test_stopping_a_file_stream_closes_its_download() -> None:
    vfs = WandbVFS(WandbConfig(entities=["lab"]))
    closed: list[str] = []

    async def download(url: str) -> AsyncGenerator[bytes, None]:
        try:
            yield b"first"
            pytest.fail("read past the requested chunk")
        finally:
            closed.append(url)

    vfs.accessor.client.file = AsyncMock(return_value={"url": "/log"})
    vfs.accessor.client.download = download
    stream = await vfs.read(_path("lab/project/run/files/log.txt"))
    assert isinstance(stream, AsyncGenerator)
    assert await anext(stream) == b"first"
    await stream.aclose()
    assert closed == ["/log"]


@pytest.mark.asyncio
async def test_preview_stops_and_closes_when_rows_outgrow_memory() -> None:
    vfs = WandbVFS(WandbConfig(entities=["lab"], page_size=3))
    path = _path("lab/project/run/history.jsonl")
    pulled: list[int] = []
    closed = 0

    async def history(
        variables: RunVariables, limit: int | None = None
    ) -> AsyncGenerator[dict[str, int | str], None]:
        nonlocal closed
        try:
            for step in (0, 3, 6)[:limit]:
                pulled.append(step)
                yield {"_step": step, "name": "é"}
        finally:
            closed += 1

    vfs.accessor.client.history = history
    expected = '{"_step":0,"name":"é"}\n{"_step":3,"name":"é"}\n'.encode()
    budget = MemoryBudget(len(expected), lambda: 0)
    assert await run_with_memory(budget, vfs.first_lines(path, 2)) == expected
    assert closed == 1
    pulled.clear()
    tight = MemoryBudget(len(expected), lambda: 1)
    with pytest.raises(MemoryExhausted):
        await run_with_memory(tight, vfs.first_lines(path, 3))
    assert pulled == [0, 3]
    assert closed == 2
