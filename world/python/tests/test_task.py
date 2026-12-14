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
import json
from collections.abc import Iterator
from pathlib import Path
from typing import Any

import aiohttp
import pytest
import simworld
from simworld import Task, process

NOTE = {
    "id": "F1",
    "channelId": "C1",
    "messageTs": "1767225600.000100",
    "name": "note.txt",
    "title": "note",
    "mimetype": "text/plain",
    "filetype": "text",
}


def write_table(folder: Path, table: str, *rows: dict[str, Any]) -> None:
    """Write a world's table, one row a line.

    Args:
        folder (Path): the world's folder.
        table (str): the table.
        *rows (dict[str, Any]): its rows.
    """
    folder.mkdir(parents=True, exist_ok=True)
    lines = "".join(json.dumps(row) + "\n" for row in rows)
    (folder / f"{table}.jsonl").write_text(lines)


async def runs_on(url: str) -> int:
    """How many runs the sim at ``url`` holds.

    Args:
        url (str): the sim's origin.
    """
    async with aiohttp.ClientSession() as http:
        async with http.get(f"{url}/_world/health") as resp:
            runs: int = (await resp.json())["runs"]
            return runs


@pytest.fixture(autouse=True)
def no_sims() -> Iterator[None]:
    """End the sims a test's tasks started, so the next test starts
    from none."""
    yield
    process.end_all()


@pytest.fixture
def board(tmp_path: Path) -> Path:
    """A Trello world of one workspace."""
    world = tmp_path / "board"
    write_table(world, "workspaces", {"id": "w1", "name": "team"})
    return world


@pytest.fixture
def chat(tmp_path: Path) -> Path:
    """A Slack world whose one file row names a file of the world."""
    world = tmp_path / "chat"
    (world / "blobs").mkdir(parents=True)
    (world / "blobs" / "note.txt").write_bytes(b"hello from a world\n")
    channel = {"id": "C1", "name": "general", "kind": "channel"}
    write_table(world, "channels", {**channel, "created": 1767225600})
    write_table(world, "files", {**NOTE, "contentPath": "blobs/note.txt"})
    return world


def test_a_world_is_a_folder_or_rows() -> None:
    task = Task(
        {"slack": "worlds/slack", "linear": {"issues": []}},
        "incident",
        epoch="2026-01-05T09:00:00Z",
        tenants={"slack": ["T1"]},
    )
    assert task.name == "incident"
    assert task.worlds == {"slack": "worlds/slack", "linear": {"issues": []}}
    assert task.settings("slack") == {
        "epoch": "2026-01-05T09:00:00Z",
        "tenants": ["T1"],
        "extras": None,
    }


def test_a_task_with_no_name_takes_a_fresh_one() -> None:
    names = {Task({"trello": {}}).name for _ in range(3)}
    assert len(names) == 3


def test_a_task_names_a_world() -> None:
    with pytest.raises(ValueError, match="at least one service"):
        Task({})


def test_a_world_that_is_neither_folder_nor_rows_is_refused() -> None:
    with pytest.raises(TypeError, match="slack must be a folder or rows"):
        Task({"slack": 7})  # type: ignore[dict-item]


def test_settings_for_a_service_with_no_world_are_refused() -> None:
    with pytest.raises(ValueError, match="names github, which it has no"):
        Task({"slack": "chat"}, tenants={"github": ["integ"]})


def test_a_task_files_folders_are_found_from_its_own_folder(
    tmp_path: Path,
) -> None:
    worlds = {
        "slack": "worlds/slack",
        "linear": {"issues": []},
        "notion": "/elsewhere/notion",
    }
    path = tmp_path / "task.json"
    stated = {"name": "seven", "worlds": worlds, "tenants": {"slack": ["T1"]}}
    path.write_text(json.dumps(stated))
    task = Task.read(path)
    assert task.name == "seven"
    assert task.worlds == {
        "slack": str(tmp_path / "worlds" / "slack"),
        "linear": {"issues": []},
        "notion": "/elsewhere/notion",
    }
    assert task.tenants == {"slack": ["T1"]}


def test_a_task_file_states_what_a_task_takes(tmp_path: Path) -> None:
    path = tmp_path / "task.json"
    path.write_text(json.dumps({"worlds": {"trello": {}}, "turns": 8}))
    with pytest.raises(ValueError, match="not turns"):
        Task.read(path)
    path.write_text(json.dumps({"worlds": {"trello": {}}, "epoch": 8}))
    with pytest.raises(ValueError, match="epoch must be a string"):
        Task.read(path)


def test_a_task_file_is_read_as_utf8(tmp_path: Path) -> None:
    path = tmp_path / "task.json"
    path.write_bytes(json.dumps({"worlds": {"slack": "café"}}).encode())
    assert Task.read(path).worlds == {"slack": str(tmp_path / "café")}


@pytest.mark.asyncio
async def test_a_task_starts_the_sims_it_needs_and_loads_each_world(
    board: Path, chat: Path
) -> None:
    task = Task({"trello": board, "slack": chat}, "incident")
    await task.start()
    try:
        for service in ("trello", "slack"):
            sim = process.running(service)
            assert sim is not None
            assert task.run(service).url == f"{sim.url}/_run/incident"
        [workspace] = await task.run("trello").rows("workspaces")
        assert workspace["name"] == "team"
        [note] = await task.run("slack").rows("files")
        assert note["size"] == 19
        assert base64.b64decode(note["blob"]) == b"hello from a world\n"
    finally:
        await task.stop()


@pytest.mark.asyncio
async def test_a_task_runs_on_the_sim_this_process_runs(board: Path) -> None:
    with simworld.serve("trello") as sim:
        task = Task({"trello": board})
        await task.start()
        try:
            assert task.run("trello").origin == sim.url
        finally:
            await task.stop()


@pytest.mark.asyncio
async def test_tasks_that_start_at_once_share_one_sim_a_service() -> None:
    one = Task({"mem0": {"memories": []}})
    two = Task({"mem0": {"memories": []}})
    await asyncio.gather(one.start(), two.start())
    try:
        assert one.run("mem0").origin == two.run("mem0").origin
        assert len(process.RUNNING["mem0"]) == 1
    finally:
        await one.stop()
        await two.stop()


@pytest.mark.asyncio
async def test_rows_in_a_task_load_as_its_world() -> None:
    task = Task({"trello": {"workspaces": [{"id": "w2", "name": "ops"}]}})
    await task.start()
    try:
        listed = await task.run("trello").rows("workspaces")
        assert [row["id"] for row in listed] == ["w2"]
    finally:
        await task.stop()


@pytest.mark.asyncio
async def test_a_reset_puts_the_tasks_world_back(chat: Path) -> None:
    task = Task({"slack": chat})
    await task.start()
    try:
        await task.run("slack").remove_rows("files")
        await task.reset()
        [note] = await task.run("slack").rows("files")
        assert note["size"] == 19
    finally:
        await task.stop()


@pytest.mark.asyncio
async def test_a_stop_drops_the_runs_and_leaves_the_sims(board: Path) -> None:
    task = Task({"trello": board})
    await task.start()
    sim = process.running("trello")
    assert sim is not None
    held = await runs_on(sim.url)
    await task.stop()
    assert await runs_on(sim.url) == held - 1
    with pytest.raises(RuntimeError, match="is not started"):
        task.run("trello")


@pytest.mark.asyncio
async def test_a_stop_made_while_the_task_starts_drops_what_it_loaded(
    board: Path,
) -> None:
    sim = await asyncio.to_thread(process.sim_for, "trello")
    idle = await runs_on(sim.url)
    task = Task({"trello": board})
    starting = asyncio.ensure_future(task.start())
    await asyncio.sleep(0)
    await task.stop()
    await starting
    assert await runs_on(sim.url) == idle
    with pytest.raises(RuntimeError, match="is not started"):
        task.run("trello")


@pytest.mark.asyncio
async def test_a_task_starts_once(board: Path) -> None:
    task = Task({"trello": board})
    done = await asyncio.gather(
        task.start(), task.start(), return_exceptions=True
    )
    try:
        refused = [each for each in done if isinstance(each, RuntimeError)]
        assert len(refused) == 1
        assert "is started already" in str(refused[0])
    finally:
        await task.stop()


@pytest.mark.asyncio
async def test_a_task_that_fails_to_start_leaves_no_run(
    board: Path, chat: Path
) -> None:
    services = ("trello", "slack")
    sims = [await asyncio.to_thread(process.sim_for, s) for s in services]
    idle = [await runs_on(sim.url) for sim in sims]
    write_table(chat, "files", {**NOTE, "contentPath": "blobs/gone.txt"})
    task = Task({"trello": board, "slack": chat})
    with pytest.raises(AssertionError, match="a file its world has not"):
        await task.start()
    assert [await runs_on(sim.url) for sim in sims] == idle
    with pytest.raises(RuntimeError, match="is not started"):
        task.run("trello")


@pytest.mark.asyncio
async def test_a_service_the_task_has_no_world_for_has_no_run(
    board: Path,
) -> None:
    task = Task({"trello": board})
    with pytest.raises(KeyError, match="no world for slack"):
        task.run("slack")


@pytest.mark.asyncio
async def test_a_task_loads_its_own_snapshot_back(
    board: Path, chat: Path
) -> None:
    task = Task({"trello": board, "slack": chat})
    await task.start()
    try:
        taken = await task.snapshot()
        assert {s: run["service"] for s, run in taken.items()} == {
            "trello": "trello",
            "slack": "slack",
        }
        await task.run("trello").add_rows(
            {"workspaces": [{"id": "w2", "name": "ops"}]}
        )
        await task.run("slack").remove_rows("files")
        await task.load(taken)
        listed = await task.run("trello").rows("workspaces")
        assert [row["id"] for row in listed] == ["w1"]
        [note] = await task.run("slack").rows("files")
        assert note["size"] == 19
    finally:
        await task.stop()


@pytest.mark.asyncio
async def test_a_load_reads_its_snapshot_when_it_is_called(
    board: Path, chat: Path
) -> None:
    task = Task({"trello": board, "slack": chat})
    await task.start()
    try:
        taken = await task.snapshot()
        await task.run("trello").remove_rows("workspaces")
        await task.run("slack").remove_rows("files")
        reading = asyncio.ensure_future(task.snapshot())
        await asyncio.sleep(0)
        given = dict(taken)
        loading = asyncio.ensure_future(task.load(given))
        await asyncio.sleep(0)
        given.pop("trello")
        await reading
        await loading
        [workspace] = await task.run("trello").rows("workspaces")
        assert workspace["id"] == "w1"
        [note] = await task.run("slack").rows("files")
        assert note["size"] == 19
    finally:
        await task.stop()


@pytest.mark.asyncio
async def test_a_task_not_started_starts_from_a_snapshot_and_its_world(
    chat: Path,
) -> None:
    task = Task({"slack": chat})
    await task.start()
    await task.run("slack").remove_rows("files")
    taken = await task.snapshot()
    await task.stop()
    process.end_all()
    fork = Task({"slack": {"channels": []}})
    await fork.load(taken)
    try:
        assert process.running("slack") is not None
        assert await fork.run("slack").rows("files") == []
        await fork.reset()
        [note] = await fork.run("slack").rows("files")
        assert note["size"] == 19
    finally:
        await fork.stop()


@pytest.mark.asyncio
async def test_a_loaded_task_resets_the_tenants_its_snapshot_seeded(
    board: Path,
) -> None:
    task = Task({"trello": board}, tenants={"trello": ["team"]})
    await task.start()
    taken = await task.snapshot()
    await task.stop()
    fork = Task({"trello": board})
    await fork.load(taken)
    assert fork.settings("trello")["tenants"] == ["team"]
    origin = fork.run("trello").origin
    team = simworld.Run(origin, {"x-simworld-tenant": "team"}, fork.name)
    try:
        await team.remove_rows("workspaces")
        await fork.reset()
        [workspace] = await team.rows("workspaces")
        assert workspace["id"] == "w1"
    finally:
        await team.close(drop=False)
        await fork.stop()
    assert fork.settings("trello")["tenants"] is None


@pytest.mark.asyncio
async def test_a_snapshot_that_seeded_no_tenant_resets_the_tasks_own(
    board: Path,
) -> None:
    sim = await asyncio.to_thread(process.sim_for, "trello")
    bare = simworld.Run(sim.url, {}, "bare")
    try:
        assert await bare.rows("workspaces") == []
        taken = await bare.snapshot()
    finally:
        await bare.close()
    assert not any(tenant["seeded"] for tenant in taken["tenants"].values())
    fork = Task({"trello": board})
    await fork.load({"trello": taken})
    try:
        assert fork.settings("trello")["tenants"] is None
        await fork.run("trello").add_rows(
            {"workspaces": [{"id": "w9", "name": "loose"}]}
        )
        await fork.reset()
        assert await fork.run("trello").rows("workspaces") == []
    finally:
        await fork.stop()


@pytest.mark.asyncio
async def test_a_load_copies_each_runs_snapshot_when_it_is_called(
    board: Path,
) -> None:
    task = Task({"trello": board}, tenants={"trello": ["team"]})
    await task.start()
    taken = await task.snapshot()
    await task.stop()
    fork = Task({"trello": board})
    await fork.start()
    try:
        reading = asyncio.ensure_future(fork.snapshot())
        await asyncio.sleep(0)
        loading = asyncio.ensure_future(fork.load(taken))
        await asyncio.sleep(0)
        taken["trello"]["tenants"]["team"]["seeded"] = False
        await reading
        await loading
        assert fork.settings("trello")["tenants"] == ["team"]
    finally:
        await fork.stop()


@pytest.mark.asyncio
async def test_a_snapshot_waits_for_the_start_it_was_called_behind(
    board: Path,
) -> None:
    task = Task({"trello": board})
    starting = asyncio.ensure_future(task.start())
    await asyncio.sleep(0)
    try:
        taken = await task.snapshot()
        assert list(taken) == ["trello"]
    finally:
        await starting
        await task.stop()


@pytest.mark.asyncio
async def test_a_snapshot_that_is_not_the_tasks_is_refused(
    board: Path,
) -> None:
    task = Task({"trello": board})
    with pytest.raises(RuntimeError, match="is not started"):
        await task.snapshot()
    with pytest.raises(ValueError, match="trello; the snapshot is of slack"):
        await task.load({"slack": {}})
    with pytest.raises(ValueError, match="the snapshot is of no service"):
        await task.load({})
    with pytest.raises(TypeError, match="snapshot trello must be a dict"):
        await task.load({"trello": None})  # type: ignore[dict-item]
    with pytest.raises(RuntimeError, match="is not started"):
        task.run("trello")


@pytest.mark.asyncio
async def test_a_task_that_fails_to_load_leaves_no_run(
    board: Path, chat: Path
) -> None:
    task = Task({"trello": board, "slack": chat})
    await task.start()
    taken = await task.snapshot()
    await task.stop()
    services = ("trello", "slack")
    sims = [await asyncio.to_thread(process.sim_for, s) for s in services]
    idle = [await runs_on(sim.url) for sim in sims]
    other = {**taken, "slack": {**taken["slack"], "schema": "0" * 64}}
    fork = Task(task.worlds)
    with pytest.raises(AssertionError, match="another slack schema"):
        await fork.load(other)
    assert [await runs_on(sim.url) for sim in sims] == idle
    with pytest.raises(RuntimeError, match="is not started"):
        fork.run("trello")


@pytest.mark.asyncio
async def test_a_started_task_loads_each_run_its_sim_takes(
    board: Path, chat: Path
) -> None:
    task = Task({"trello": board, "slack": chat})
    await task.start()
    try:
        taken = await task.snapshot()
        await task.run("trello").remove_rows("workspaces")
        await task.run("slack").remove_rows("files")
        other = {**taken, "slack": {**taken["slack"], "schema": "0" * 64}}
        with pytest.raises(AssertionError, match="another slack schema"):
            await task.load(other)
        [workspace] = await task.run("trello").rows("workspaces")
        assert workspace["id"] == "w1"
        assert await task.run("slack").rows("files") == []
    finally:
        await task.stop()
