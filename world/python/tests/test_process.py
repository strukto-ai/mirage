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

import subprocess
import sys
from pathlib import Path

import aiohttp
import mirageworld
import pytest
from mirageworld.process import origin_of


@pytest.fixture
def worlds(tmp_path: Path) -> Path:
    """A fixture root holding one empty Box account."""
    (tmp_path / "box" / "v1").mkdir(parents=True)
    (tmp_path / "box" / "v1" / "items.jsonl").write_text("")
    return tmp_path


def test_home_is_the_folder_beside_the_package(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("MIRAGEWORLD_HOME", raising=False)
    package = Path(mirageworld.__file__).resolve().parent
    assert mirageworld.home() == package.parents[1] / "typescript"


def test_the_environment_names_another_home(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("MIRAGEWORLD_HOME", str(tmp_path))
    assert mirageworld.home() == tmp_path


def test_a_relative_home_is_the_callers(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("MIRAGEWORLD_HOME", "fakes")
    assert mirageworld.home() == Path.cwd() / "fakes"


def test_importing_one_module_loads_no_client() -> None:
    code = (
        "import sys, mirageworld.constants; "
        "assert 'mirageworld.run' not in sys.modules; "
        "assert 'aiohttp' not in sys.modules; "
        "import mirageworld; assert mirageworld.Run.__name__ == 'Run'"
    )
    subprocess.run([sys.executable, "-c", code], check=True)


def test_command_serves_the_service_on_its_fixture_root(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("MIRAGEWORLD_HOME", str(tmp_path))
    assert mirageworld.command(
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


def test_command_leaves_the_fixture_to_the_fake_when_none_is_named(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("MIRAGEWORLD_HOME", str(tmp_path))
    assert "--fixture" not in mirageworld.command("box", tmp_path)


def test_command_resolves_a_relative_fixture_root(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.chdir(tmp_path)
    argv = mirageworld.command("box", "worlds")
    assert argv[argv.index("--fixture-root") + 1] == str(Path.cwd() / "worlds")


def test_command_names_no_fixture_root_for_an_empty_world(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    monkeypatch.setenv("MIRAGEWORLD_HOME", str(tmp_path))
    assert "--fixture-root" not in mirageworld.command("box")


def test_only_an_announce_line_names_an_origin() -> None:
    assert origin_of("BOX_URL=http://127.0.0.1:5096/\n") == (
        "http://127.0.0.1:5096"
    )
    assert origin_of("listening on 5096") is None


@pytest.mark.asyncio
async def test_serve_runs_the_fake_while_the_context_lasts(
    worlds: Path,
) -> None:
    with mirageworld.serve("box", worlds) as origin:
        async with aiohttp.ClientSession() as http:
            async with http.get(f"{origin}/_kit/health") as resp:
                assert (await resp.json())["service"] == "box"
    async with aiohttp.ClientSession() as http:
        with pytest.raises(aiohttp.ClientConnectionError):
            await http.get(f"{origin}/_kit/health")


@pytest.mark.asyncio
async def test_start_answers_the_origin_and_stop_ends_the_fake(
    worlds: Path,
) -> None:
    origin, process = await mirageworld.start("box", worlds)
    try:
        run = mirageworld.Run(origin, {"Authorization": "Bearer one"})
        try:
            await run.record_requests()
            assert await run.requests() == []
        finally:
            await run.close()
    finally:
        await mirageworld.stop(process)
    assert process.returncode is not None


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
    with mirageworld.serve("mem0") as origin:
        run = mirageworld.Run(origin, {"Authorization": "Token one"})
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
async def test_serve_reads_a_relative_fixture_root_from_the_callers_folder(
    monkeypatch: pytest.MonkeyPatch, worlds: Path
) -> None:
    monkeypatch.chdir(worlds.parent)
    with mirageworld.serve("box", worlds.name) as origin:
        async with aiohttp.ClientSession() as http:
            async with http.get(f"{origin}/_kit/health") as resp:
                assert (await resp.json())["service"] == "box"


@pytest.mark.asyncio
async def test_rows_loaded_into_trello_name_each_boards_people() -> None:
    ada = {"id": "m1", "boardId": "b1", "username": "ada", "fullName": "Ada"}
    bo = {"id": "m2", "boardId": "b1", "username": "bo", "fullName": "Bo"}
    rows = {
        "workspaces": [{"id": "w1", "displayName": "Acme", "name": "acme"}],
        "boards": [{"id": "b1", "workspaceId": "w1", "name": "Roadmap"}],
        "members": [ada, bo],
    }
    with mirageworld.serve("trello") as origin:
        run = mirageworld.Run(origin, {})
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
    with mirageworld.serve("trello") as origin:
        run = mirageworld.Run(origin, {})
        try:
            await run.replace_rows(rows)
            for members in ([ada], []):
                await run.replace_rows({"members": members})
                actions = await run.call("GET", "/cards/c1/actions")
                assert actions[0]["memberCreator"]["username"] == "cy"
        finally:
            await run.close()


def test_a_fake_that_cannot_start_fails_with_its_status(
    tmp_path: Path,
) -> None:
    with pytest.raises(RuntimeError, match="before it announced"):
        with mirageworld.serve("no-such-service", tmp_path):
            pass
