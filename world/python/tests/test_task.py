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
from simworld import World, process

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
    """End the sims a test's worlds started, so the next test starts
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
    world = World(
        {"slack": "worlds/slack", "linear": {"issues": []}},
        "incident",
        epoch="2026-01-05T09:00:00Z",
        accounts={"slack": ["T1"]},
    )
    assert world.name == "incident"
    assert world.services == {
        "slack": "worlds/slack",
        "linear": {"issues": []},
    }
    assert world.settings("slack") == {
        "epoch": "2026-01-05T09:00:00Z",
        "tenants": ["T1"],
        "extras": None,
    }


def test_a_world_with_no_name_takes_a_fresh_one() -> None:
    names = {World({"trello": {}}).name for _ in range(3)}
    assert len(names) == 3


def test_a_world_requires_at_least_one_service() -> None:
    with pytest.raises(ValueError, match="at least one service"):
        World({})


def test_service_configurations_check_account_names_and_services() -> None:
    with pytest.raises(TypeError, match="use a service class"):
        simworld.ServiceConfig()
    assert simworld.Slack().data == simworld.Data()
    assert World(hf_hub=simworld.HFHub()).services == {
        "hf-hub": simworld.Data()
    }
    assert World(slack=simworld.Slack(account="eng")).services == {
        "slack": {"accounts": {"eng": simworld.Data()}}
    }
    with pytest.raises(ValueError, match="duplicate service"):
        World({"slack": {}}, slack=simworld.Slack())
    with pytest.raises(ValueError, match="expected slack"):
        World(slack=simworld.Trello())
    with pytest.raises(ValueError, match="at least one account"):
        World(slack=[])
    with pytest.raises(ValueError, match="needs an account"):
        World(slack=[simworld.Slack()])
    with pytest.raises(ValueError, match="invalid account"):
        simworld.Slack(account="")
    with pytest.raises(ValueError, match="duplicate slack account"):
        World(slack=[simworld.Slack(account="x"), simworld.Slack(account="x")])


@pytest.mark.asyncio
async def test_hub_dataset_pins_the_commit_across_pages_and_services() -> None:
    repo = "datasets/team/benchmark"
    sha = "a" * 40
    created = "2026-01-01T00:00:00.000Z"
    files = {
        f"data/test/case-{n:02}/slack/channels.jsonl": (
            b'{"id":"C1","name":"incident","kind":"channel","created":1}'
        )
        for n in range(51)
    }
    files["data/test/case-50/slack/docs/a #1.bin"] = b"\xff\x00"
    data = simworld.Data(
        tables={
            "repos": [
                {
                    "kind": "datasets",
                    "namespace": "team",
                    "name": "benchmark",
                    "sourceDir": "data",
                    "createdAt": created,
                }
            ],
            "commits": [
                {
                    "repo": repo,
                    "sha": sha,
                    "message": "initial",
                    "createdAt": created,
                }
            ],
            "refs": [
                {"repo": repo, "refType": "branch", "name": "main", "sha": sha}
            ],
        },
        files=files,
    )
    async with World(hf_hub=simworld.HFHub(data, account="team")) as library:
        hub = library.service("hf-hub")
        source = simworld.HuggingFace(endpoint=hub.url, token="team")
        cases = simworld.Dataset(
            "hf://datasets/team/benchmark/test", connector=source
        )
        assert (await cases[-1]["slack"].load()).files == {
            "docs/a #1.bin": b"\xff\x00"
        }
        await hub.state.delete("refs")
        async with World(slack=simworld.Slack(cases[0]["slack"])) as world:
            assert (await world.service("slack").state.get("channels"))[0][
                "name"
            ] == "incident"
        with pytest.raises(FileNotFoundError):
            await cases["missing"].load()
        with pytest.raises(RuntimeError, match="status 404"):
            await simworld.Dataset("team/missing", connector=source).load()


class MemoryFiles:
    def __init__(self) -> None:
        self.listings: list[str] = []
        self.sources = {
            "memory://case/slack": {
                "channels.jsonl": (
                    b'{"id":"C1","name":"general",'
                    b'"kind":"channel","created":1}\n'
                )
            },
            "memory://case/trello": {
                "workspaces.jsonl": b'{"id":"w1","name":"Team"}\n'
            },
        }

    async def keys(self, root: str) -> list[str]:
        self.listings.append(root)
        await asyncio.sleep(0)
        return ["case", "another"]

    async def read(self, root: str) -> dict[str, bytes]:
        return self.sources.pop(root)


@pytest.mark.asyncio
async def test_one_dataset_supplies_multiple_services_and_resets_offline() -> (
    None
):
    files = MemoryFiles()
    case = simworld.Dataset("memory://", connector=files)[0]
    ops = simworld.Data(
        tables={
            "channels": [
                {
                    "id": "C2",
                    "name": "operations",
                    "kind": "channel",
                    "created": 1,
                }
            ]
        }
    )
    world = World(
        slack=[
            simworld.Slack(case["slack"], account="eng"),
            simworld.Slack(ops, account="ops"),
        ],
        trello=simworld.Trello(case["trello"]),
    )
    assert len(files.sources) == 2
    assert not files.listings
    async with world:
        assert not files.sources
        assert files.listings == ["memory://"]
        eng = world.service("slack", account="eng")
        other = world.service("slack", account="ops")
        board = world.service("trello")
        assert (await board.state.get("workspaces"))[0]["name"] == "Team"
        assert (await other.state.get("channels"))[0]["name"] == "operations"
        await eng.state.delete("channels")
        taken = await world.snapshot()
        await world.reset()
        assert (await eng.state.get("channels"))[0]["name"] == "general"
        await world.load(taken)
        assert await eng.state.get("channels") == []
        assert files.listings == ["memory://"]
    async with World(slack=simworld.Slack()) as empty:
        assert await empty.service("slack").state.get("channels") == []


def test_a_world_that_is_neither_folder_nor_rows_is_refused() -> None:
    with pytest.raises(TypeError, match="slack must be a folder or rows"):
        World({"slack": 7})  # type: ignore[dict-item]


def test_settings_for_a_service_with_no_world_are_refused() -> None:
    with pytest.raises(ValueError, match="names unknown services: github"):
        World({"slack": "chat"}, accounts={"github": ["integ"]})


def test_a_world_files_folders_are_found_from_its_own_folder(
    tmp_path: Path,
) -> None:
    worlds = {
        "slack": "worlds/slack",
        "linear": {"issues": []},
        "notion": "/elsewhere/notion",
    }
    path = tmp_path / "world.json"
    stated = {
        "name": "seven",
        "services": worlds,
        "accounts": {"slack": ["T1"]},
    }
    path.write_text(json.dumps(stated))
    world = World.read(path)
    assert world.name == "seven"
    assert world.services == {
        "slack": str(tmp_path / "worlds" / "slack"),
        "linear": {"issues": []},
        "notion": "/elsewhere/notion",
    }
    assert world.accounts == {"slack": ["T1"]}


def test_a_world_file_states_what_a_world_takes(tmp_path: Path) -> None:
    path = tmp_path / "world.json"
    path.write_text(json.dumps({"services": {"trello": {}}, "turns": 8}))
    with pytest.raises(ValueError, match="not turns"):
        World.read(path)
    path.write_text(json.dumps({"services": {"trello": {}}, "epoch": 8}))
    with pytest.raises(ValueError, match="epoch must be a string"):
        World.read(path)


def test_a_world_file_is_read_as_utf8(tmp_path: Path) -> None:
    path = tmp_path / "world.json"
    path.write_bytes(json.dumps({"services": {"slack": "café"}}).encode())
    assert World.read(path).services == {"slack": str(tmp_path / "café")}


@pytest.mark.asyncio
async def test_a_world_starts_and_seeds_each_service(
    board: Path, chat: Path
) -> None:
    world = World({"trello": board, "slack": chat}, "incident")
    await world.start()
    try:
        for service in ("trello", "slack"):
            sim = process.running(service)
            assert sim is not None
            assert world.service(service).url == f"{sim.url}/_run/incident"
        [workspace] = await world.service("trello").state.get("workspaces")
        assert workspace["name"] == "team"
        [note] = await world.service("slack").state.get("files")
        assert note["size"] == 19
        assert base64.b64decode(note["blob"]) == b"hello from a world\n"
    finally:
        await world.stop()


@pytest.mark.asyncio
async def test_a_world_runs_on_the_sim_this_process_runs(board: Path) -> None:
    with simworld.serve("trello") as sim:
        world = World({"trello": board})
        await world.start()
        try:
            assert world.service("trello").origin == sim.url
        finally:
            await world.stop()


@pytest.mark.asyncio
async def test_worlds_that_start_at_once_share_one_sim_a_service() -> None:
    one = World({"mem0": {"memories": []}})
    two = World({"mem0": {"memories": []}})
    await asyncio.gather(one.start(), two.start())
    try:
        assert one.service("mem0").origin == two.service("mem0").origin
        assert len(process.RUNNING["mem0"]) == 1
    finally:
        await one.stop()
        await two.stop()


@pytest.mark.asyncio
async def test_inline_rows_seed_a_service() -> None:
    world = World({"trello": {"workspaces": [{"id": "w2", "name": "ops"}]}})
    await world.start()
    try:
        listed = await world.service("trello").state.get("workspaces")
        assert [row["id"] for row in listed] == ["w2"]
    finally:
        await world.stop()


@pytest.mark.asyncio
async def test_reset_restores_the_initial_data(chat: Path) -> None:
    world = World({"slack": chat})
    await world.start()
    try:
        await world.service("slack").state.delete("files")
        await world.reset()
        [note] = await world.service("slack").state.get("files")
        assert note["size"] == 19
    finally:
        await world.stop()


@pytest.mark.asyncio
async def test_a_stop_drops_the_runs_and_leaves_the_sims(board: Path) -> None:
    world = World({"trello": board})
    await world.start()
    sim = process.running("trello")
    assert sim is not None
    held = await runs_on(sim.url)
    await world.stop()
    assert await runs_on(sim.url) == held - 1
    with pytest.raises(RuntimeError, match="is not started"):
        world.service("trello")


@pytest.mark.asyncio
async def test_a_stop_made_while_the_world_starts_drops_what_it_loaded(
    board: Path,
) -> None:
    sim = await asyncio.to_thread(process.sim_for, "trello")
    idle = await runs_on(sim.url)
    world = World({"trello": board})
    starting = asyncio.ensure_future(world.start())
    await asyncio.sleep(0)
    await world.stop()
    await starting
    assert await runs_on(sim.url) == idle
    with pytest.raises(RuntimeError, match="is not started"):
        world.service("trello")


@pytest.mark.asyncio
async def test_a_world_starts_once(board: Path) -> None:
    world = World({"trello": board})
    done = await asyncio.gather(
        world.start(), world.start(), return_exceptions=True
    )
    try:
        refused = [each for each in done if isinstance(each, RuntimeError)]
        assert len(refused) == 1
        assert "is started already" in str(refused[0])
    finally:
        await world.stop()


@pytest.mark.asyncio
async def test_a_world_that_fails_to_start_leaves_no_run(
    board: Path, chat: Path
) -> None:
    services = ("trello", "slack")
    sims = [await asyncio.to_thread(process.sim_for, s) for s in services]
    idle = [await runs_on(sim.url) for sim in sims]
    write_table(chat, "files", {**NOTE, "contentPath": "blobs/gone.txt"})
    world = World({"trello": board, "slack": chat})
    with pytest.raises(AssertionError, match="a file its world has not"):
        await world.start()
    assert [await runs_on(sim.url) for sim in sims] == idle
    with pytest.raises(RuntimeError, match="is not started"):
        world.service("trello")


@pytest.mark.asyncio
async def test_unknown_service_is_rejected(
    board: Path,
) -> None:
    world = World({"trello": board})
    with pytest.raises(KeyError, match="no service slack"):
        world.service("slack")


@pytest.mark.asyncio
async def test_a_world_loads_its_own_snapshot_back(
    board: Path, chat: Path
) -> None:
    world = World({"trello": board, "slack": chat})
    await world.start()
    try:
        taken = await world.snapshot()
        assert {s: run["service"] for s, run in taken.items()} == {
            "trello": "trello",
            "slack": "slack",
        }
        await world.service("trello").raw.add_rows(
            {"workspaces": [{"id": "w2", "name": "ops"}]}
        )
        await world.service("slack").state.delete("files")
        await world.load(taken)
        listed = await world.service("trello").state.get("workspaces")
        assert [row["id"] for row in listed] == ["w1"]
        [note] = await world.service("slack").state.get("files")
        assert note["size"] == 19
    finally:
        await world.stop()


@pytest.mark.asyncio
async def test_a_load_reads_its_snapshot_when_it_is_called(
    board: Path, chat: Path
) -> None:
    world = World({"trello": board, "slack": chat})
    await world.start()
    try:
        taken = await world.snapshot()
        await world.service("trello").state.delete("workspaces")
        await world.service("slack").state.delete("files")
        reading = asyncio.ensure_future(world.snapshot())
        await asyncio.sleep(0)
        given = dict(taken)
        loading = asyncio.ensure_future(world.load(given))
        await asyncio.sleep(0)
        given.pop("trello")
        await reading
        await loading
        [workspace] = await world.service("trello").state.get("workspaces")
        assert workspace["id"] == "w1"
        [note] = await world.service("slack").state.get("files")
        assert note["size"] == 19
    finally:
        await world.stop()


@pytest.mark.asyncio
async def test_a_world_can_start_from_a_snapshot(
    chat: Path,
) -> None:
    world = World({"slack": chat})
    await world.start()
    await world.service("slack").state.delete("files")
    taken = await world.snapshot()
    await world.stop()
    process.end_all()
    fork = World({"slack": {"channels": []}})
    await fork.load(taken)
    try:
        assert process.running("slack") is not None
        assert await fork.service("slack").state.get("files") == []
        await fork.reset()
        [note] = await fork.service("slack").state.get("files")
        assert note["size"] == 19
    finally:
        await fork.stop()


@pytest.mark.asyncio
async def test_a_fault_targets_the_only_seeded_tenant(chat: Path) -> None:
    world = World({"slack": chat}, accounts={"slack": ["eng"]})
    await world.start()
    try:
        slack = world.service("slack")
        await slack.response("POST", "/api/chat.postMessage", status=429)
        assert await post_message(slack.url, "eng") == 429
        assert await post_message(slack.url, "eng") == 200
        [message] = await slack.state.get("messages", {"text": "incident"})
        assert message["channelId"] == "C1"
    finally:
        await world.stop()


@pytest.mark.asyncio
async def test_hold_keeps_its_account_during_a_scoped_reset(
    chat: Path,
) -> None:
    async with World(slack=simworld.Slack(chat, account="eng")) as world:
        run = world.runs["slack"]

        async def add_account() -> None:
            await run.reset(world={"accounts": {"ops": chat}})

        await run.before_next([("POST", "/api/chat.postMessage")], add_account)
        assert await post_message(run.url, "eng") == 200
        assert (
            len(
                await run.account("eng").rows("messages", {"text": "incident"})
            )
            == 1
        )
        assert not await run.account("ops").rows(
            "messages", {"text": "incident"}
        )


async def post_message(url: str, tenant: str) -> int:
    """Post through the Slack API as the agent.

    Args:
        url (str): the run's endpoint.
        tenant (str): the workspace selected by the bot token.
    """
    async with aiohttp.ClientSession(
        timeout=aiohttp.ClientTimeout(total=5)
    ) as http:
        async with http.post(
            f"{url}/api/chat.postMessage",
            headers={"Authorization": f"Bearer xoxb-{tenant}"},
            json={"channel": "C1", "text": "incident"},
        ) as response:
            if response.status == 200:
                assert (await response.json())["ok"]
            return response.status


@pytest.mark.asyncio
async def test_account_controls_are_isolated_and_share_the_run(
    chat: Path,
) -> None:
    world = World({"slack": chat}, accounts={"slack": ["eng", "ops"]})
    await world.start()
    try:
        slack = world.runs["slack"]
        with pytest.raises(ValueError, match="invalid account"):
            world.service("slack", account="")
        with pytest.raises(ValueError, match="unknown account"):
            world.service("slack", account="typo")
        with pytest.raises(ValueError, match="multiple accounts"):
            world.service("slack")
        eng = world.service("slack", account="eng")
        ops = world.service("slack", account="ops")
        await eng.raw.record_requests()
        await eng.response("POST", "/api/chat.postMessage", status=429)
        taken = await world.snapshot()
        assert await post_message(slack.url, "ops") == 200
        assert await post_message(slack.url, "eng") == 429
        assert await eng.raw.requests() == ["POST /api/chat.postMessage"]
        assert await eng.state.get("messages", {"text": "incident"}) == []
        assert len(await ops.state.get("messages", {"text": "incident"})) == 1
        await world.load(taken)
        assert await post_message(slack.url, "eng") == 429
        assert await ops.state.get("messages", {"text": "incident"}) == []

        async def remove_files() -> None:
            await ops.state.delete("files")

        await ops.raw.before_next(
            [("POST", "/api/chat.postMessage")], remove_files
        )
        assert await post_message(slack.url, "ops") == 200
        assert len(slack.changes) == 1
        await asyncio.gather(*slack.changes)
        assert await ops.state.get("files") == []
        assert len(await eng.state.get("files")) == 1
        files = "/_world/rows/files"
        assert await slack.call("GET", f"{files}?_tenant=ops") == {"rows": []}
        assert await slack.call(
            "GET", files, headers={"authorization": "Bearer xoxb-ops"}
        ) == {"rows": []}
        await slack.reset(tenants=["eng"])
        with pytest.raises(ValueError, match="multiple accounts"):
            await slack.rows("files")
        assert await ops.state.get("files") == []
        await world.reset()
        assert len(await ops.state.get("files")) == 1
    finally:
        await world.stop()
    assert slack.http.closed


@pytest.mark.asyncio
async def test_a_loaded_world_resets_the_accounts_its_snapshot_seeded(
    board: Path,
) -> None:
    world = World({"trello": board}, accounts={"trello": ["team"]})
    await world.start()
    taken = await world.snapshot()
    await world.stop()
    fork = World({"trello": board})
    await fork.load(taken)
    assert fork.settings("trello")["tenants"] == ["team"]
    team = fork.service("trello", account="team")
    try:
        assert await fork.service("trello").state.delete("workspaces") == 1
        assert await team.state.get("workspaces") == []
        await fork.reset()
        [workspace] = await team.state.get("workspaces")
        assert workspace["id"] == "w1"
    finally:
        await fork.stop()
    assert fork.settings("trello")["tenants"] is None


@pytest.mark.asyncio
async def test_a_snapshot_that_seeded_no_tenant_resets_the_worlds_own(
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
    fork = World({"trello": board})
    await fork.load({"trello": taken})
    try:
        assert fork.settings("trello")["tenants"] is None
        await fork.service("trello").raw.add_rows(
            {"workspaces": [{"id": "w9", "name": "loose"}]}
        )
        await fork.reset()
        assert await fork.service("trello").state.get("workspaces") == []
    finally:
        await fork.stop()


@pytest.mark.asyncio
async def test_a_load_copies_each_runs_snapshot_when_it_is_called(
    board: Path,
) -> None:
    world = World({"trello": board}, accounts={"trello": ["team"]})
    await world.start()
    taken = await world.snapshot()
    await world.stop()
    fork = World({"trello": board})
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
    world = World({"trello": board})
    starting = asyncio.ensure_future(world.start())
    await asyncio.sleep(0)
    try:
        taken = await world.snapshot()
        assert list(taken) == ["trello"]
    finally:
        await starting
        await world.stop()


@pytest.mark.asyncio
async def test_a_snapshot_that_is_not_the_worlds_is_refused(
    board: Path,
) -> None:
    world = World({"trello": board})
    with pytest.raises(RuntimeError, match="is not started"):
        await world.snapshot()
    with pytest.raises(ValueError, match="trello; the snapshot is of slack"):
        await world.load({"slack": {}})
    with pytest.raises(ValueError, match="the snapshot is of no service"):
        await world.load({})
    with pytest.raises(TypeError, match="snapshot trello must be a dict"):
        await world.load({"trello": None})  # type: ignore[dict-item]
    with pytest.raises(RuntimeError, match="is not started"):
        world.service("trello")


@pytest.mark.asyncio
async def test_a_world_that_fails_to_load_leaves_no_run(
    board: Path, chat: Path
) -> None:
    world = World({"trello": board, "slack": chat})
    await world.start()
    taken = await world.snapshot()
    await world.stop()
    services = ("trello", "slack")
    sims = [await asyncio.to_thread(process.sim_for, s) for s in services]
    idle = [await runs_on(sim.url) for sim in sims]
    other = {**taken, "slack": {**taken["slack"], "schema": "0" * 64}}
    fork = World(world.services)
    with pytest.raises(AssertionError, match="another slack schema"):
        await fork.load(other)
    assert [await runs_on(sim.url) for sim in sims] == idle
    with pytest.raises(RuntimeError, match="is not started"):
        fork.service("trello")


@pytest.mark.asyncio
async def test_a_started_world_loads_each_accepted_snapshot(
    board: Path, chat: Path
) -> None:
    world = World({"trello": board, "slack": chat})
    await world.start()
    try:
        taken = await world.snapshot()
        await world.service("trello").state.delete("workspaces")
        await world.service("slack").state.delete("files")
        other = {**taken, "slack": {**taken["slack"], "schema": "0" * 64}}
        with pytest.raises(AssertionError, match="another slack schema"):
            await world.load(other)
        [workspace] = await world.service("trello").state.get("workspaces")
        assert workspace["id"] == "w1"
        assert await world.service("slack").state.get("files") == []
    finally:
        await world.stop()


@pytest.mark.asyncio
async def test_account_data_follows_slack_tokens_and_survives_reset(
    chat: Path,
) -> None:
    root = chat.parent
    channel = {"id": "C1", "name": "sales", "kind": "channel", "created": 1}
    actor = {
        "id": "U2",
        "name": "pat",
        "realName": "Pat",
        "email": "pat@example.test",
    }
    sales_data = {"channels": [channel], "users": [actor]}
    data = {"slack": {"accounts": {"TENG": "chat", "TSALES": sales_data}}}
    path = root / "world.json"
    path.write_text(json.dumps({"services": data}))
    async with World.read(path) as world:
        eng = world.service("slack", account="TENG")
        sales = world.service("slack", account="TSALES")
        assert eng.url == sales.url
        assert len(await eng.state.get("files")) == 1
        assert await sales.state.get("files") == []
        async with aiohttp.ClientSession() as http:
            for token, team, user, name in [
                ("xoxb-TENG", "TENG", "UBOT", "general"),
                ("xoxb-TSALES", "TSALES", "UBOT", "sales"),
                ("xoxp-TSALES.U2", "TSALES", "U2", "sales"),
            ]:
                headers = {"Authorization": f"Bearer {token}"}
                async with http.post(
                    f"{eng.url}/api/auth.test", headers=headers
                ) as reply:
                    identity = await reply.json()
                    assert (identity["team_id"], identity["user_id"]) == (
                        team,
                        user,
                    )
                async with http.get(
                    f"{eng.url}/api/conversations.list", headers=headers
                ) as reply:
                    assert [
                        row["name"] for row in (await reply.json())["channels"]
                    ] == [name]
        await sales.state.insert(
            "channels", {**channel, "id": "C2", "name": "new"}
        )
        assert (
            await sales.state.update(
                "channels", where={"id": "C2"}, values={"name": "edited"}
            )
            == 1
        )
        assert (
            len(await sales.state.get("channels", where={"name": "edited"}))
            == 1
        )
        assert not await eng.state.get("channels", where={"id": "C2"})
        assert await sales.state.delete("channels", where={"id": "C2"}) == 1
        await sales.state.delete("channels")
        taken = await world.snapshot()
        await world.reset()
        assert (await sales.state.get("channels"))[0]["name"] == "sales"
    with pytest.raises(RuntimeError, match="not started"):
        world.service("slack")
    fork = World({"slack": {}})
    await fork.load(taken)
    try:
        sales = fork.service("slack", account="TSALES")
        assert not await sales.state.get("channels")
        await fork.reset()
        assert (await sales.state.get("channels"))[0]["name"] == "sales"
        assert (
            len(await fork.service("slack", account="TENG").state.get("files"))
            == 1
        )
    finally:
        await fork.stop()


@pytest.mark.asyncio
async def test_remove_one_response_keeps_other_rules_and_data(
    chat: Path,
) -> None:
    route = "/api/chat.postMessage"
    async with World(
        {"slack": {"accounts": {"eng": chat, "ops": chat}}}
    ) as world:
        eng = world.service("slack", account="eng")
        ops = world.service("slack", account="ops")
        first = await eng.response("POST", route, status=429, times=3)
        second = await eng.response("POST", route, status=503)
        await ops.response("POST", route, status=502)
        assert await post_message(eng.url, "eng") == 429
        taken = await world.snapshot()
        assert await first.remove()
        assert not await first.remove()
        assert await post_message(eng.url, "eng") == 503
        assert not await second.remove()
        assert await post_message(eng.url, "eng") == 200
        await world.load(taken)
        assert await first.remove()
        assert await post_message(eng.url, "eng") == 503
        await eng.response("POST", route, status=403)
        await eng.clear_responses()
        assert await post_message(eng.url, "eng") == 200
        assert await post_message(ops.url, "ops") == 502
        assert len(await eng.state.get("messages", {"text": "incident"})) == 1
        await world.reset()
        fresh = await eng.response("POST", route, status=408)
        assert not await first.remove()
        assert await fresh.remove()


@pytest.mark.asyncio
async def test_context_drops_world_on_error(board: Path) -> None:
    world = World({"trello": board})
    with pytest.raises(RuntimeError, match="agent failed"):
        async with world:
            run = world.runs["trello"]
            raise RuntimeError("agent failed")
    assert run.http.closed
    assert not world.runs
