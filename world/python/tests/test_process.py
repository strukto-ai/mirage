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
import json
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import aiohttp
import pytest
import simworld
from simworld import process
from simworld.process import origin_of


def test_leaf_import_is_lazy() -> None:
    subprocess.run(
        [
            sys.executable,
            "-c",
            """
import sys
import simworld.constants

assert "simworld.connectors" not in sys.modules
assert "simworld.services" not in sys.modules
assert simworld.RUN_TOKENS == simworld.constants.RUN_TOKENS
for name in simworld.__all__:
    getattr(simworld, name)
""",
        ],
        check=True,
    )


OWNER = """
import asyncio

import simworld


async def main() -> None:
    world = simworld.World({"trello": {}})
    await world.start()
    print(world.service("trello").origin, flush=True)
    await asyncio.sleep(600)


asyncio.run(main())
"""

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


def test_home_is_the_folder_beside_the_package(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("SIMWORLD_HOME", raising=False)
    package = Path(simworld.__file__).resolve().parent
    assert simworld.home() == package.parents[1] / "typescript"


def test_the_environment_names_another_home(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("SIMWORLD_HOME", str(tmp_path))
    assert simworld.home() == tmp_path


def test_a_relative_home_is_the_callers(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("SIMWORLD_HOME", "sims")
    assert simworld.home() == Path.cwd() / "sims"


def test_a_checkout_runs_its_source(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("SIMWORLD_HOME", raising=False)
    root = simworld.home()
    argv, cwd = process.program()
    assert argv == [
        str(root / "node_modules" / ".bin" / "tsx"),
        str(root / "src" / "cli.ts"),
    ]
    assert cwd == root


def test_an_installed_package_runs_the_server_it_ships(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.delenv("SIMWORLD_HOME", raising=False)
    monkeypatch.delenv("SIMWORLD_NODE", raising=False)
    monkeypatch.setattr(process, "home", lambda: tmp_path / "typescript")
    argv, cwd = process.program()
    assert argv == [process.node(), str(process.SERVER)]
    assert Path(argv[0]).is_file()
    assert process.SERVER.parent == Path(simworld.__file__).parent / "server"
    assert cwd is None
    assert simworld.command("trello")[:3] == [*argv, "serve"]


def test_the_environment_names_another_node(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv("SIMWORLD_NODE", "/opt/node/bin/node")
    assert process.node() == "/opt/node/bin/node"


def test_command_serves_the_service_on_its_fixture_root(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("SIMWORLD_HOME", str(tmp_path))
    assert simworld.command(
        "hf-hub", "/worlds", port=7, fixture="cli", flags=("--mcp-port", "0")
    ) == [
        str(tmp_path / "node_modules" / ".bin" / "tsx"),
        str(tmp_path / "src" / "cli.ts"),
        "serve",
        "hf-hub",
        "--port",
        "7",
        "--fixture-root",
        "/worlds",
        "--fixture",
        "cli",
        "--mcp-port",
        "0",
    ]


def test_command_leaves_the_fixture_to_the_sim_when_none_is_named(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("SIMWORLD_HOME", str(tmp_path))
    assert "--fixture" not in simworld.command("box", tmp_path)


def test_command_resolves_a_relative_fixture_root(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.chdir(tmp_path)
    argv = simworld.command("box", "worlds")
    assert argv[argv.index("--fixture-root") + 1] == str(Path.cwd() / "worlds")


def test_command_names_no_fixture_root_for_an_empty_world(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("SIMWORLD_HOME", str(tmp_path))
    assert "--fixture-root" not in simworld.command("box")


def test_only_an_announce_line_names_an_origin() -> None:
    assert origin_of("BOX_URL=http://127.0.0.1:5096/\n") == (
        "http://127.0.0.1:5096"
    )
    assert origin_of("listening on 5096") is None


@pytest.mark.asyncio
async def test_serve_runs_the_sim_while_the_context_lasts() -> None:
    with simworld.serve("box") as sim:
        async with aiohttp.ClientSession() as http:
            async with http.get(f"{sim.url}/_world/health") as resp:
                assert (await resp.json())["service"] == "box"
    async with aiohttp.ClientSession() as http:
        with pytest.raises(aiohttp.ClientConnectionError):
            await http.get(f"{sim.url}/_world/health")


@pytest.mark.asyncio
async def test_start_answers_the_sim_and_its_stop_ends_it() -> None:
    sim = await simworld.start("box")
    try:
        assert sim.service == "box"
        run = sim.run({"Authorization": "Bearer one"}, "named")
        try:
            assert run.url == f"{sim.url}/_run/named"
            await run.record_requests()
            assert await run.requests() == []
            assert await run.request_report() == {
                "requests": [],
                "summary": {"peak_in_flight": 0},
            }
            assert await run.stop_requests() == {
                "requests": [],
                "summary": {"peak_in_flight": 0},
            }
            assert await run.profile() is None
            assert await run.set_profile({"default": {"delay_ms": 0}}) == {
                "default": {"delay_ms": 0}
            }
            assert await run.profile() == {"default": {"delay_ms": 0}}
            assert await run.clear_profile() == {"default": {"delay_ms": 0}}
            assert await run.profile() is None
        finally:
            await run.close()
    finally:
        await sim.stop()
    assert sim.process.returncode is not None
    await sim.stop()


def test_a_sim_started_on_one_loop_stops_on_another() -> None:
    sim = asyncio.run(simworld.start("trello"))
    try:
        assert sim.process.poll() is None
    finally:
        asyncio.run(sim.stop())
    assert sim.process.returncode is not None


@pytest.mark.asyncio
async def test_a_sim_stopped_inside_its_context_ends_once() -> None:
    with simworld.serve("trello") as sim:
        await sim.stop()
        assert sim.process.returncode is not None


@pytest.mark.asyncio
async def test_a_start_cancelled_midway_leaves_no_sim(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    begun: list[simworld.Sim] = []
    begin = process.begin

    def recording(*args: Any) -> simworld.Sim:
        begun.append(begin(*args))
        return begun[0]

    ended: list[int] = []
    end = process.end

    def ending(*args: Any) -> None:
        ended.append(threading.get_ident())
        end(*args)

    monkeypatch.setattr(process, "begin", recording)
    monkeypatch.setattr(process, "end", ending)
    starting = asyncio.create_task(simworld.start("trello"))
    await asyncio.sleep(0)
    starting.cancel()
    with pytest.raises(asyncio.CancelledError):
        await starting
    async with asyncio.timeout(process.START_SECONDS):
        while not begun or begun[0].process.poll() is None:
            await asyncio.sleep(0.01)
    assert ended and threading.get_ident() not in ended


@pytest.mark.asyncio
async def test_a_started_sim_is_the_one_this_process_runs_until_it_stops() -> (
    None
):
    first = await simworld.start("box")
    second = await simworld.start("box")
    try:
        assert process.running("box") is first
        await first.stop()
        assert process.running("box") is second
    finally:
        await second.stop()
    assert process.running("box") is None
    with simworld.serve("box") as sim:
        assert process.running("box") is sim
    assert process.running("box") is None


@pytest.mark.asyncio
async def test_a_run_fills_an_empty_world_and_resets_it() -> None:
    memory = {
        "id": "mem-one",
        "userId": "ada",
        "memory": "Planning happens on Tuesday.",
        "metadataJson": {},
        "createdAt": "2026-01-01T10:00:00Z",
        "updatedAt": "2026-01-01T10:00:00Z",
        "score": 0.9,
    }
    with simworld.serve("mem0") as sim:
        run = sim.run({"Authorization": "Token one"})
        try:
            await run.replace_rows({"memories": [memory]})
            await run.run_clock("2030-01-01T00:00:00.000Z")
            got = await run.call("GET", "/v1/memories/mem-one")
            assert got["memory"] == memory["memory"]
            await run.reset()
            async with run.http.get(f"{run.url}/v1/memories/mem-one") as resp:
                assert resp.status == 404
        finally:
            await run.close()


@pytest.mark.asyncio
async def test_a_run_reads_adds_changes_and_removes_rows() -> None:
    with simworld.serve("trello") as sim:
        run = sim.run({})
        try:
            await run.replace_rows(
                {
                    "workspaces": [{"id": "w1", "name": "team"}],
                    "boards": [
                        {"id": "b1", "workspaceId": "w1", "name": "Plan"}
                    ],
                    "lists": [{"id": "l1", "boardId": "b1", "name": "Doing"}],
                    "cards": [{"id": "c1", "listId": "l1", "name": "first"}],
                }
            )
            await run.add_rows(
                {
                    "cards": [
                        {"id": "c2", "listId": "l1", "name": "second"},
                        {"id": "c3", "listId": "l1", "name": "third"},
                    ]
                }
            )
            cards = await run.rows("cards")
            assert [row["name"] for row in cards] == [
                "first",
                "second",
                "third",
            ]
            assert [row["seq"] for row in cards] == [0, 1, 2]
            assert "tenant" not in cards[0]

            where = {"id": ["c1", "c3"]}
            assert await run.change_rows("cards", where, {"closed": True}) == 2
            closed = await run.rows("cards", {"closed": True})
            assert [row["id"] for row in closed] == ["c1", "c3"]
            assert (await run.call("GET", "/cards/c3"))["closed"] is True

            assert await run.rows("cards", {"id": []}) == []
            assert (
                await run.change_rows("cards", {"id": []}, {"name": ""}) == 0
            )
            assert await run.remove_rows("cards", {"id": []}) == 0
            assert await run.remove_rows("cards", {"id": "c2"}) == 1
            assert await run.remove_rows("cards") == 2
            assert await run.rows("cards") == []
            assert [b["name"] for b in await run.rows("boards")] == ["Plan"]
        finally:
            await run.close()


@pytest.mark.asyncio
async def test_a_bare_reset_loads_the_run_with_its_world_again(
    chat: Path,
) -> None:
    with simworld.serve("slack") as sim:
        run = sim.run({})
        try:
            await run.reset(world=chat)
            await run.remove_rows("files")
            await run.reset()
            [note] = await run.rows("files")
            assert note["size"] == 19
        finally:
            await run.close()


@pytest.mark.asyncio
async def test_a_snapshot_of_a_run_keeps_the_world_it_was_loaded_with(
    chat: Path,
) -> None:
    with simworld.serve("slack") as sim:
        run = sim.run({}, "first")
        other = sim.run({}, "second")
        try:
            await run.reset(world=chat)
            taken = await run.snapshot()
            assert "fixture" not in taken
            assert set(taken["world"]["files"]) == {"blobs/note.txt"}
            await other.load(taken)
            await other.remove_rows("files")
            await other.reset()
            [note] = await other.rows("files")
            assert note["size"] == 19
        finally:
            await run.close()
            await other.close()


@pytest.mark.asyncio
async def test_a_world_naming_a_file_it_has_not_is_refused(
    chat: Path,
) -> None:
    write_table(chat, "files", {**NOTE, "contentPath": "blobs/gone.txt"})
    with simworld.serve("slack") as sim:
        run = sim.run({})
        try:
            with pytest.raises(AssertionError, match="a file its world has"):
                await run.reset(world=chat)
        finally:
            await run.close()


@pytest.mark.asyncio
async def test_a_rows_call_naming_a_file_is_refused() -> None:
    with simworld.serve("slack") as sim:
        run = sim.run({})
        try:
            with pytest.raises(AssertionError, match="carries no files"):
                await run.replace_rows(
                    {"files": [{**NOTE, "contentPath": "blobs/note.txt"}]}
                )
            assert await run.rows("files") == []
        finally:
            await run.close()


@pytest.mark.asyncio
async def test_rows_loaded_into_trello_name_each_boards_people() -> None:
    ada = {"id": "m1", "boardId": "b1", "username": "ada", "fullName": "Ada"}
    bo = {"id": "m2", "boardId": "b1", "username": "bo", "fullName": "Bo"}
    rows = {
        "workspaces": [{"id": "w1", "displayName": "Acme", "name": "acme"}],
        "boards": [{"id": "b1", "workspaceId": "w1", "name": "Roadmap"}],
        "members": [ada, bo],
    }
    with simworld.serve("trello") as sim:
        run = sim.run({})
        try:
            await run.replace_rows(rows)
            people = await run.call("GET", "/boards/b1/members")
            assert [person["username"] for person in people] == ["ada", "bo"]
            await run.replace_rows({"members": [bo]})
            people = await run.call("GET", "/boards/b1/members")
            assert [person["username"] for person in people] == ["bo"]
        finally:
            await run.close()


@pytest.mark.asyncio
async def test_rows_loaded_into_linear_take_their_numbers_and_labels() -> None:
    issue = {"teamId": "T1", "title": "Ship", "stateId": "S1"}
    rows = {
        "teams": [{"id": "T1", "key": "ENG", "name": "Engineering"}],
        "states": [{"teamId": "T1", "id": "S1", "name": "Todo"}],
        "labels": [{"teamId": "T1", "id": "L1", "name": "bug"}],
        "issues": [
            {**issue, "id": "I7", "identifier": "ENG-7", "labelIds": ["L1"]}
        ],
    }
    with simworld.serve("linear") as sim:
        run = sim.run({"Authorization": "lin_api_any"})
        try:
            await run.replace_rows(rows)
            [stored] = await run.rows("issues")
            assert (stored["number"], stored["labelIds"]) == (7, None)
            links = await run.rows("issueLabels")
            assert [(at["issueId"], at["labelId"]) for at in links] == [
                ("I7", "L1")
            ]
            await run.add_rows(
                {"issues": [{**issue, "id": "I8", "identifier": "ENG-8"}]}
            )
            numbers = [row["number"] for row in await run.rows("issues")]
            assert numbers == [7, 8]
            links = await run.rows("issueLabels")
            assert [at["issueId"] for at in links] == ["I7"]
        finally:
            await run.close()


@pytest.mark.asyncio
async def test_rows_loaded_into_discord_hold_a_guilds_people_and_posts() -> (
    None
):
    ada = {"user": {"id": "311", "username": "ada"}, "nick": "a"}
    post = {
        "id": "1196393339289600000",
        "author": "311",
        "content": "hello",
        "timestamp": "2024-01-15T10:00:00.000000+00:00",
    }
    guild = {"id": "111", "name": "Server", "members": [ada]}
    channel = {"guildId": "111", "type": 0}
    channels = [
        {**channel, "id": "211", "name": "general", "position": 0},
        {**channel, "id": "212", "name": "random", "position": 1},
    ]
    with simworld.serve("discord") as sim:
        run = sim.run({"Authorization": "Bot any"})
        try:
            await run.replace_rows(
                {
                    "channels": channels,
                    "guilds": [{**guild, "messages": {"211": [post]}}],
                }
            )
            [stored] = await run.rows("guilds")
            assert (stored["idNum"], stored["members"]) == (111, None)
            people = await run.rows("discordMembers")
            assert [person["username"] for person in people] == ["ada"]
            posts = await run.rows("discordMessages")
            assert [(p["channelId"], p["content"]) for p in posts] == [
                ("211", "hello")
            ]
            assert posts[0]["idNum"] == post["id"]
            last = {
                c["id"]: c["lastMessageId"] for c in await run.rows("channels")
            }
            assert last == {"211": post["id"], "212": None}

            later = {**post, "id": "1196619831705600000", "content": "bye"}
            await run.replace_rows(
                {"guilds": [{**guild, "messages": {"212": [later]}}]}
            )
            posts = await run.rows("discordMessages")
            assert sorted((p["channelId"], p["content"]) for p in posts) == [
                ("211", "hello"),
                ("212", "bye"),
            ]
            assert len(await run.rows("discordMembers")) == 1
            named = {"nick": "countess"}
            assert await run.change_rows("discordMembers", {}, named) == 1
            [person] = await run.rows("discordMembers")
            assert person["nick"] == "countess"
        finally:
            await run.close()


@pytest.mark.asyncio
async def test_a_discord_world_keeps_the_posts_it_states_itself(
    tmp_path: Path,
) -> None:
    world = tmp_path / "discord" / "v1"
    world.mkdir(parents=True)
    tables = {
        "guilds": {"id": "111", "name": "Server"},
        "channels": {
            "id": "211",
            "guildId": "111",
            "name": "general",
            "type": 0,
            "position": 0,
        },
        "discordMessages": {
            "id": "1196393339289600000",
            "idNum": "1196393339289600000",
            "channelId": "211",
            "guildId": "111",
            "content": "hello",
            "timestamp": "2024-01-15T10:00:00.000000+00:00",
            "authorJson": "{}",
            "attachmentsJson": "[]",
        },
    }
    for table, row in tables.items():
        (world / f"{table}.jsonl").write_text(json.dumps(row) + "\n")
    with simworld.serve("discord") as sim:
        run = sim.run({"Authorization": "Bot any"})
        try:
            await run.reset(world)
            posts = await run.rows("discordMessages")
            assert [post["content"] for post in posts] == ["hello"]
        finally:
            await run.close()


@pytest.mark.asyncio
async def test_rows_loaded_into_slack_size_their_files() -> None:
    plan = {
        "id": "F1",
        "name": "plan.txt",
        "title": "Plan",
        "mimetype": "text/plain",
        "filetype": "text",
        "content": "plan\n",
        "channelId": "C1",
        "messageTs": "1762300860.000001",
    }
    with simworld.serve("slack") as sim:
        run = sim.run({"Authorization": "Bearer xoxb-team"})
        try:
            await run.replace_rows({"files": [plan]})
            [stored] = await run.rows("files")
            assert (stored["size"], stored["timestamp"]) == (5, 1762300860)
            await run.change_rows(
                "files", {"id": "F1"}, {"content": "plans\n"}
            )
            [stored] = await run.rows("files")
            assert stored["size"] == 6
        finally:
            await run.close()


@pytest.mark.asyncio
async def test_rows_loaded_into_trello_keep_a_person_on_no_board() -> None:
    ada = {"id": "m1", "boardId": "b1", "username": "ada", "fullName": "Ada"}
    rows = {
        "workspaces": [{"id": "w1", "displayName": "Acme", "name": "acme"}],
        "boards": [{"id": "b1", "workspaceId": "w1", "name": "Roadmap"}],
        "members": [ada],
        "trelloMembers": [{"id": "m9", "username": "cy", "fullName": "Cy"}],
        "lists": [{"id": "l1", "boardId": "b1", "name": "Doing"}],
        "cards": [{"id": "c1", "listId": "l1", "name": "fix bug"}],
        "comments": [
            {"id": "a1", "cardId": "c1", "memberId": "m9", "text": "done"}
        ],
    }
    with simworld.serve("trello") as sim:
        run = sim.run({})
        try:
            await run.replace_rows(rows)
            for members in ([ada], []):
                await run.replace_rows({"members": members})
                actions = await run.call("GET", "/cards/c1/actions")
                assert actions[0]["memberCreator"]["username"] == "cy"
        finally:
            await run.close()


def test_a_sim_that_says_nothing_fails_as_slow(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    silent = [sys.executable, "-c", "import time; time.sleep(60)"]
    monkeypatch.setattr(process, "program", lambda: (silent, None))
    monkeypatch.setattr(process, "START_SECONDS", 0.2)
    with pytest.raises(RuntimeError, match="did not announce"):
        with simworld.serve("trello"):
            pass


def test_a_sim_that_cannot_start_fails_with_its_status() -> None:
    with pytest.raises(RuntimeError, match="before it announced"):
        with simworld.serve("no-such-service"):
            pass


def answers(origin: str) -> bool:
    """Whether a server still listens at ``origin``.

    Args:
        origin (str): the server's origin.
    """
    at = urlsplit(origin)
    try:
        socket.create_connection((at.hostname, at.port), timeout=1).close()
    except OSError:
        return False
    return True


def test_a_sim_ends_when_the_process_that_started_it_is_killed() -> None:
    owner = subprocess.Popen(
        [sys.executable, "-c", OWNER], stdout=subprocess.PIPE, text=True
    )
    try:
        assert owner.stdout is not None
        origin = owner.stdout.readline().strip()
    finally:
        owner.kill()
        owner.wait()
        if owner.stdout is not None:
            owner.stdout.close()
    assert origin.startswith("http://"), origin
    deadline = time.monotonic() + process.START_SECONDS
    while answers(origin) and time.monotonic() < deadline:
        time.sleep(0.1)
    assert not answers(origin), f"the sim at {origin} outlived its owner"
