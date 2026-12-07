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
from constants import ACTING_USER, CLOCK, LOGIN, SNAPSHOT
from daemon import Daemon
from mcp.server.fastmcp import Context, FastMCP
from services import GATEWAY_TOOLS
from starlette.requests import Request
from starlette.responses import JSONResponse
from starlette.types import ASGIApp
from vfs_environment import VFSEnvironment

MIRAGE_PYTHON = os.environ.get(
    "VFS_MIRAGE_PYTHON",
    str(Path(__file__).parents[5] / "python" / ".venv" / "bin" / "python"),
)
USER = "pat@example.com"
CLOCK_TIME = {"now": "2026-07-01T21:58:17Z"}
gateway = FastMCP("gateway")


@gateway.tool()
def greet(message: str, ctx: Context) -> str:
    """The message, with the role it was sent as."""
    role = ctx.request_context.request.headers[ROLE_HEADER]
    return f"{role}: {message}"


@gateway.tool()
def linear_get_issue(id: str) -> str:
    """The issue, as the benchmark's Linear server answers."""
    return f"issue {id}"


def linear_tool() -> str:
    """Another of the tools the benchmark's Linear server serves."""
    return ""


for name in GATEWAY_TOOLS["linear"]:
    if name != "linear_get_issue":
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
    refused = await shell(linear_env, "gateway linear-get-issue --id OPS-1")
    kept = await shell(linear_env, "gateway greet --message hi")
    skill = await extension(
        linear_env, SKILL_EXTENSION_URI, {"name": "vfs"}, method="get"
    )

    assert "issue OPS-1" not in refused
    assert kept == "solver: hi"
    assert "linear-get-issue" not in skill["skill_md"]
    assert "greet" in skill["skill_md"]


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
