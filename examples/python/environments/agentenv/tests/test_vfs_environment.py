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
import os
import socket
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

import httpx
import pytest
import uvicorn
from agentenv_protocol import (
    DATA_OBJECTS_EXTENSION_URI,
    ROLE_HEADER,
    SKILL_EXTENSION_URI,
    FilePart,
    ToolSession,
)
from agentenv_protocol.client import (
    add_data,
    get_card,
    get_data,
    invoke_extension,
    reset_data,
)
from agentenv_protocol.types import FileWithBytes, FileWithUri
from bundle import SERVICES
from clock import GatewayClock
from constants import ACTING_USER, CLOCK, LOGIN, SNAPSHOT
from daemon import Daemon
from mcp.server.fastmcp import Context, FastMCP
from mirage_workspace import MirageWorkspace
from services import GATEWAY_TOOLS
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.types import ASGIApp
from vfs_environment import VFSEnvironment

MIRAGE_PYTHON = os.environ.get(
    "VFS_MIRAGE_PYTHON",
    str(Path(__file__).parents[5] / "python" / ".venv" / "bin" / "python"),
)
needs_quickjs = pytest.mark.skipif(
    not os.environ.get("MIRAGE_QUICKJS_HOME"), reason="no QuickJS"
)
USER = "pat@example.com"
CLOCK_TIME = {"now": "2026-07-01T21:58:17Z"}
LOGGED: list[str] = []
# What the gateway refuses its next get_time calls with.
FAILING: list[str] = []
gateway = FastMCP("gateway")


@gateway.tool()
def greet(message: str, ctx: Context) -> str:
    """The message, with the role it was sent as."""
    role = ctx.request_context.request.headers[ROLE_HEADER]
    return f"{role}: {message}"


@gateway.tool()
def get_time(ctx: Context) -> str:
    """The time, a call the gateway logs with its caller."""
    LOGGED.append(ctx.request_context.request.headers[ROLE_HEADER])
    if FAILING:
        raise ValueError(FAILING.pop())
    return CLOCK_TIME["now"]


@gateway.tool()
def linear_get_attachments(id: str) -> str:
    """An issue's attachments, as the benchmark's Linear server answers."""
    return f"issue {id}"


def linear_tool() -> str:
    """Another of the tools the benchmark's Linear server serves."""
    return ""


for name in GATEWAY_TOOLS["linear"]:
    if name != "linear_get_attachments":
        gateway.add_tool(linear_tool, name=name)


@gateway.custom_route("/clock/time", methods=["GET"])
async def clock_time(request: Request) -> JSONResponse:
    return JSONResponse({"virtual_time": CLOCK_TIME["now"]})


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


@asynccontextmanager
async def served(app: ASGIApp) -> AsyncIterator[str]:
    port = free_port()
    config = uvicorn.Config(app, port=port, log_level="warning")
    server = uvicorn.Server(config)
    task = asyncio.create_task(server.serve())
    while not server.started:
        await asyncio.sleep(0.05)
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        await task


@pytest.fixture(scope="module")
def daemon() -> Daemon:
    if not Path(MIRAGE_PYTHON).exists():
        pytest.skip(f"no Mirage at {MIRAGE_PYTHON}; set VFS_MIRAGE_PYTHON")
    with Daemon.spawn(MIRAGE_PYTHON, free_port()) as daemon:
        yield daemon


@pytest.fixture(scope="module")
async def gateway_url() -> str:
    async with served(gateway.streamable_http_app()) as url:
        yield url


@pytest.fixture
async def env(daemon: Daemon, gateway_url: str) -> str:
    CLOCK_TIME["now"] = "2026-07-01T21:58:17Z"
    vfs = VFSEnvironment(daemon, f"{gateway_url}/mcp")
    async with served(vfs.create_app().streamable_http_app()) as url:
        yield url
        await reset_data(url)


@pytest.fixture
async def linear_env(daemon: Daemon, gateway_url: str) -> str:
    vfs = VFSEnvironment(daemon, f"{gateway_url}/mcp", ("linear",))
    async with served(vfs.create_app().streamable_http_app()) as url:
        yield url
        await reset_data(url)


async def shell(env: str, command: str) -> str:
    async with ToolSession(mcp_url=f"{env}/mcp", role="solver") as session:
        result = await session.call_tool("shell", {"command": command})
    return result.text.strip()


async def extension(
    env: str, uri: str, params: dict, method: str | None = None
):
    return await invoke_extension(
        env, await get_card(env), uri, params, method=method
    )


def file_part(path: str, data: bytes) -> FilePart:
    return FilePart(
        file=FileWithBytes(bytes=base64.b64encode(data).decode()),
        metadata={DATA_OBJECTS_EXTENSION_URI: {"path": path}},
    )


async def test_shell_calls_the_gateway_as_the_caller(env: str) -> None:
    assert await shell(env, "gateway greet --message hi") == "solver: hi"


async def test_set_acting_user_calls_the_gateway_as_that_user(
    env: str,
) -> None:
    await extension(env, ACTING_USER, {"user_email": USER})

    said = await shell(env, "gateway greet --message hi")

    assert said == f"{USER}: hi"


@pytest.mark.skipif(
    bool(os.environ.get("MIRAGE_QUICKJS_HOME")),
    reason="Code Mode keeps its workspace",
)
async def test_the_workspace_follows_the_gateway_clock(
    gateway_url: str, env: str
) -> None:
    clock_url = f"{gateway_url}/clock/time"
    await extension(
        env,
        CLOCK,
        {"env_get_time_url": clock_url, "timezone": "America/Chicago"},
    )

    started = await shell(env, "date '+%F %H:%M %Z'; echo kept > /notes.txt")
    CLOCK_TIME["now"] = "2026-07-02T15:00:00Z"
    moved = await shell(env, "date '+%F %H:%M %Z'; cat /notes.txt")

    assert started == "2026-07-01 16:58 CDT"
    assert moved.splitlines() == ["2026-07-02 10:00 CDT", "kept"]


async def test_data_add_and_get_carry_the_acting_users_files(env: str) -> None:
    await extension(env, ACTING_USER, {"user_email": USER})
    await add_data(env, [file_part("inbox/seed.txt", b"seed\n")])

    got = await get_data(env, paths=["inbox"])

    assert await shell(env, "cat /inbox/seed.txt") == "seed"
    [part] = got.parts
    assert part.metadata == {
        DATA_OBJECTS_EXTENSION_URI: {"path": "inbox/seed.txt"}
    }
    assert base64.b64decode(part.file.bytes) == b"seed\n"


async def test_data_add_reads_a_file_part_at_a_uri(
    env: str, tmp_path: Path
) -> None:
    await extension(env, ACTING_USER, {"user_email": USER})
    source = tmp_path / "seed.txt"
    source.write_bytes(b"from a uri\n")
    marker = {DATA_OBJECTS_EXTENSION_URI: {"path": "inbox/uri.txt"}}

    await add_data(
        env, [FilePart(file=FileWithUri(uri=source.as_uri()), metadata=marker)]
    )

    assert await shell(env, "cat /inbox/uri.txt") == "from a uri"


async def test_data_get_keeps_a_newline_in_a_file_name(env: str) -> None:
    await extension(env, ACTING_USER, {"user_email": USER})
    await shell(env, "mkdir /inbox; echo two > \"$(printf '/inbox/a\\nb')\"")

    got = await get_data(env, paths=["inbox"])

    [part] = got.parts
    assert part.metadata == {
        DATA_OBJECTS_EXTENSION_URI: {"path": "inbox/a\nb"}
    }
    assert base64.b64decode(part.file.bytes) == b"two\n"


@pytest.mark.skipif(
    bool(os.environ.get("MIRAGE_QUICKJS_HOME")),
    reason="Code Mode takes no snapshot",
)
async def test_data_get_and_add_carry_the_acting_users_workspace_as_a_snapshot(
    env: str,
) -> None:
    await extension(env, ACTING_USER, {"user_email": USER})
    await shell(env, "echo kept > /notes.txt")

    snapshot = await get_data(env)
    await shell(env, "rm /notes.txt")
    await add_data(env, snapshot.parts)

    assert snapshot.parts[0].file.mimeType == SNAPSHOT
    assert await shell(env, "cat /notes.txt") == "kept"


async def test_the_skill_is_the_workspace_skill_md(env: str) -> None:
    skill = await extension(
        env, SKILL_EXTENSION_URI, {"name": "vfs"}, method="get"
    )

    assert skill["name"] == "vfs"
    assert "greet" in skill["skill_md"]
    assert "VFS.md" in skill["files"]


async def test_a_mocked_services_gateway_tool_is_refused_and_others_kept(
    linear_env: str,
) -> None:
    refused = await shell(
        linear_env, "gateway linear-get-attachments --id OPS-1"
    )
    kept = await shell(linear_env, "gateway greet --message hi")
    skill = await extension(
        linear_env, SKILL_EXTENSION_URI, {"name": "vfs"}, method="get"
    )

    assert refused.endswith("policy denied: use the linear command")
    assert kept == "solver: hi"
    assert "linear-get-attachments" not in skill["skill_md"]
    assert "greet" in skill["skill_md"]


@pytest.mark.parametrize("client", ["curl -s", "wget -qO-"])
async def test_the_gateway_is_reached_through_its_commands_alone(
    env: str, gateway_url: str, client: str
) -> None:
    url = f"{gateway_url}/clock/time"
    for line in (f"{client} {url}", f"/usr/bin/{client} {url}"):
        assert "virtual_time" not in await shell(env, line)
    assert "hi" in await shell(env, "gateway greet --message hi")


async def test_data_reset_starts_a_fresh_workspace(env: str) -> None:
    await shell(env, "echo kept > /notes.txt")

    await reset_data(env)

    assert "No such file" in await shell(env, "cat /notes.txt")


async def test_login_names_the_acting_users_workspace(
    daemon: Daemon, gateway_url: str
) -> None:
    vfs = VFSEnvironment(daemon, f"{gateway_url}/mcp")
    vfs.serve_login(2222)
    async with served(vfs.mcp.streamable_http_app()) as url:
        await extension(url, ACTING_USER, {"user_email": USER})
        await shell(url, "echo kept > /notes.txt")
        async with httpx.AsyncClient() as client:
            login = (await client.get(f"{url}{LOGIN}")).json()
        kept = await daemon.shell(login["workspace"], "cat /notes.txt")
        await reset_data(url)

    assert (login["user"], login["ssh_port"]) == (USER, 2222)
    assert kept["stdout"] == "kept\n"


async def test_a_line_over_ssh_leaves_a_call_at_the_gateway(
    daemon: Daemon, gateway_url: str
) -> None:
    LOGGED.clear()
    vfs = VFSEnvironment(daemon, f"{gateway_url}/mcp", ["linear"])
    vfs.serve_login(2222)
    async with served(vfs.mcp.streamable_http_app()) as url:
        await extension(url, ACTING_USER, {"user_email": USER})
        async with httpx.AsyncClient() as client:
            login = (await client.get(f"{url}{LOGIN}")).json()
        before = len(LOGGED)
        await daemon.shell(login["workspace"], "true")
        async with asyncio.timeout(10):
            while len(LOGGED) == before:
                await asyncio.sleep(0.05)
            before = len(LOGGED)
            FAILING.append("the gateway is busy")
            await daemon.shell(login["workspace"], "true")
            while len(LOGGED) < before + 2:
                await asyncio.sleep(0.05)
        await reset_data(url)

    assert set(LOGGED) == {USER}
    assert vfs.logging is None


async def test_the_daemon_takes_every_services_workspace(
    daemon: Daemon, gateway_url: str
) -> None:
    clock = GatewayClock()
    services = json.loads(SERVICES)
    config = MirageWorkspace(
        f"{gateway_url}/mcp", daemon, clock, services
    ).config(USER, None)
    # The stand-in gateway has few of the tools the rules name.
    config["profiles"]["default"]["commands"].pop("gateway")

    held = await daemon.create(config)

    clis = " ".join({*config["tools"]} - {"gateway"})
    assert (await daemon.shell(held, f"type {clis}"))["exit_code"] == 0
    await daemon.delete(held)
    await clock.http.aclose()


async def test_a_clone_has_run_the_lines_it_was_cloned_with(
    daemon: Daemon,
) -> None:
    held = await daemon.create({"mounts": {"/": {"vfs": "ram"}}})
    await daemon.shell(held, "true")
    await daemon.shell(held, "true")

    moved = await daemon.clone(held, {"system_time": CLOCK_TIME["now"]})

    assert await daemon.ran(moved) == await daemon.ran(held) == 2
    await daemon.delete(held)
    await daemon.delete(moved)


class Lines:
    """A daemon whose workspaces have run ``count`` lines.

    Args:
        count (int): the lines.
    """

    def __init__(self, count: int) -> None:
        self.count = count
        self.asked: list[str] = []

    async def ran(self, workspace_id: str) -> int:
        self.asked.append(workspace_id)
        return self.count

    async def delete(self, workspace_id: str) -> None:
        self.asked.append(workspace_id)


async def test_a_second_login_logs_new_lines_alone(
    gateway_url: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr("vfs_environment.LOG_SECONDS", 0.01)
    LOGGED.clear()
    lines = Lines(1)
    vfs = VFSEnvironment(lines, f"{gateway_url}/mcp", ["linear"])
    vfs.acting_user = USER
    vfs.workspace.held[USER] = "w1"
    vfs.serve_login(2222)
    async with served(vfs.mcp.streamable_http_app()) as url:
        async with httpx.AsyncClient() as client, asyncio.timeout(10):
            await client.get(f"{url}{LOGIN}")
            while not LOGGED:
                await asyncio.sleep(0.01)
            await client.get(f"{url}{LOGIN}")
            asked = len(lines.asked)
            while len(lines.asked) < asked + 3:
                await asyncio.sleep(0.01)
            again = len(LOGGED)
            # The clock moved, and a clone took the workspace's place.
            vfs.workspace.held[USER] = "w2"
            lines.count = 2
            while len(LOGGED) == again:
                await asyncio.sleep(0.01)
        followed = lines.asked[-1]
        await vfs.close()

    assert (again, followed) == (1, "w2")
    assert vfs.logging is None


@pytest.mark.parametrize(
    ("home", "tools"),
    [("", {"shell"}), ("/opt/quickjs", {"shell", "code_execute"})],
)
async def test_code_mode_is_served_where_quickjs_is(
    monkeypatch: pytest.MonkeyPatch, home: str, tools: set[str]
) -> None:
    monkeypatch.setenv("MIRAGE_QUICKJS_HOME", home)
    app = VFSEnvironment(
        Daemon("http://daemon"), "http://gateway"
    ).create_app()
    assert {t.name for t in await app.list_tools()} == tools


async def test_a_program_that_runs_long_is_waited_for() -> None:
    answers = [
        {
            "text": "Script running with cell ID c1\none ",
            "is_error": False,
            "cell_id": "c1",
        },
        {"text": "Script failed\ntwo", "is_error": True},
    ]
    asked = []

    def answer(request: httpx.Request) -> httpx.Response:
        asked.append(json.loads(request.content))
        return httpx.Response(200, json=answers[len(asked) - 1])

    daemon = Daemon("http://daemon")
    daemon.http = httpx.AsyncClient(
        base_url="http://daemon", transport=httpx.MockTransport(answer)
    )
    done = await daemon.code_execute("w1", "work()")
    assert (done["text"], done["is_error"]) == ("one two", True)
    assert asked == [
        {"name": "code_execute", "arguments": {"code": "work()"}},
        {"name": "code_wait", "arguments": {"cell_id": "c1"}},
    ]


async def test_a_program_its_caller_gave_up_on_is_stopped() -> None:
    asked, waiting = [], asyncio.Event()

    async def answer(request: httpx.Request) -> httpx.Response:
        asked.append(json.loads(request.content)["arguments"])
        if len(asked) == 2:
            waiting.set()
            await asyncio.Event().wait()
        said = {"text": "", "is_error": False, "cell_id": "c1"}
        return httpx.Response(200, json=said)

    daemon = Daemon("http://daemon")
    daemon.http = httpx.AsyncClient(
        base_url="http://daemon", transport=httpx.MockTransport(answer)
    )
    running = asyncio.create_task(daemon.code_execute("w1", "work()"))
    await waiting.wait()
    running.cancel()
    with pytest.raises(asyncio.CancelledError):
        await running
    assert asked[1:] == [
        {"cell_id": "c1"},
        {"cell_id": "c1", "terminate": True},
    ]


@pytest.mark.parametrize(
    "stopped", [httpx.ConnectError("lost too"), httpx.Response(200, text="?")]
)
async def test_a_program_whose_wait_fails_is_stopped(
    stopped: httpx.Response | httpx.ConnectError,
) -> None:
    asked = []

    def answer(request: httpx.Request) -> httpx.Response:
        asked.append(json.loads(request.content)["arguments"])
        if len(asked) == 2:
            raise httpx.ReadError("the wait was lost")
        if len(asked) == 3:
            if isinstance(stopped, httpx.ConnectError):
                raise stopped
            return stopped
        said = {"text": "", "is_error": False, "cell_id": "c1"}
        return httpx.Response(200, json=said)

    daemon = Daemon("http://daemon")
    daemon.http = httpx.AsyncClient(
        base_url="http://daemon", transport=httpx.MockTransport(answer)
    )
    with pytest.raises(httpx.ReadError):
        await daemon.code_execute("w1", "work()")
    assert asked[2:] == [{"cell_id": "c1", "terminate": True}]


async def code(env: str, program: str) -> str:
    async with ToolSession(mcp_url=f"{env}/mcp", role="solver") as session:
        result = await session.call_tool("code_execute", {"code": program})
    return result.text.strip()


@needs_quickjs
async def test_a_program_calls_the_gateway_as_the_caller(env: str) -> None:
    said = await code(
        env,
        "const r = await tools.mcp__gateway__greet({message: 'hi'});"
        "text(r.content[0].text); store('kept', 7)",
    )
    assert said == "solver: hi"
    assert await code(env, "text(load('kept'))") == "7"


@needs_quickjs
async def test_a_program_keeps_its_tools_and_values_when_the_clock_moves(
    gateway_url: str, env: str
) -> None:
    clock_url = f"{gateway_url}/clock/time"
    await extension(
        env,
        CLOCK,
        {"env_get_time_url": clock_url, "timezone": "America/Chicago"},
    )

    assert await code(env, "store('kept', 7); text('started')") == "started"
    CLOCK_TIME["now"] = "2026-07-02T15:00:00Z"

    said = await code(
        env,
        "const r = await tools.mcp__gateway__greet({message: 'hi'});"
        "text(r.content[0].text + ' ' + load('kept'))",
    )
    assert said == "solver: hi 7"
