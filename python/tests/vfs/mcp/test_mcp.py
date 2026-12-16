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

import base64
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

import pytest

from mirage import Workspace
from mirage.vfs.mcp import MCPVFS, MCPMountConfig
from tests.fixtures.mcp_server import LOGO, served_mcp


@asynccontextmanager
async def mounted() -> AsyncIterator[Workspace]:
    async with served_mcp(catalog=True) as fake:
        vfs = MCPVFS(MCPMountConfig.model_validate(fake.bearer_config()))
        ws = Workspace({"/m": vfs})
        try:
            yield ws
        finally:
            await ws.close()


async def _run(line: str) -> tuple[int, bytes, str]:
    async with mounted() as ws:
        result = await ws.shell(line)
    return (
        result.exit_code,
        result.stdout or b"",
        (result.stderr or b"").decode(),
    )


@pytest.mark.parametrize(
    "line, out",
    [
        ("ls /m", b"resources\n"),
        ("ls /m/resources/items", b"catalog\nlogo.png\n"),
        (
            "find /m -type f",
            b"/m/resources/items/catalog/apple.txt\n/m/resources/items/logo.png\n",
        ),
        ("cat /m/resources/items/catalog/apple.txt", b"apple!\n"),
        (
            "stat -c '%s %F' /m/resources/items/catalog/apple.txt",
            b"6 regular file\n",
        ),
        ("grep -rl apple /m", b"/m/resources/items/catalog/apple.txt\n"),
    ],
)
@pytest.mark.asyncio
async def test_resources_read_as_files(line, out):
    assert await _run(line) == (0, out, "")


@pytest.mark.asyncio
async def test_a_blob_reads_as_its_bytes():
    assert await _run("cat /m/resources/items/logo.png") == (
        0,
        base64.b64decode(LOGO),
        "",
    )


@pytest.mark.parametrize(
    "line, code, err",
    [
        (
            "cat /m/resources/items/nope.txt",
            1,
            "cat: /m/resources/items/nope.txt: No such file or directory\n",
        ),
        (
            "ls /m/resources/nope",
            2,
            "ls: cannot access '/m/resources/nope': No such file or directory\n",
        ),
        ("cat /m/resources", 1, "cat: /m/resources: Is a directory\n"),
        (
            "ls /m/resources/items/logo.png/x",
            2,
            "ls: cannot access '/m/resources/items/logo.png/x': Not a directory\n",
        ),
    ],
)
@pytest.mark.asyncio
async def test_a_path_no_resource_holds_refuses(line, code, err):
    assert await _run(line) == (code, b"", err)


async def _skills(view: str, line: str) -> tuple[int, bytes, str]:
    async with served_mcp(skills=True) as fake:
        config = MCPMountConfig.model_validate(
            {**fake.bearer_config(), "view": view}
        )
        ws = Workspace({"/m": MCPVFS(config)})
        try:
            result = await ws.shell(line)
        finally:
            await ws.close()
    return (
        result.exit_code,
        result.stdout or b"",
        (result.stderr or b"").decode(),
    )


@pytest.mark.parametrize(
    "view, line, out",
    [
        ("all", "ls /m", b"resources\nskills\n"),
        ("all", "ls /m/skills", b"acme\ntriage\n"),
        ("all", "cat /m/skills/triage/notes/labels.md", b"bug\n"),
        ("skills", "ls /m", b"acme\ntriage\n"),
        (
            "skills",
            "find /m -type f",
            b"/m/acme/billing/refunds/SKILL.md\n/m/triage/SKILL.md\n"
            b"/m/triage/notes/labels.md\n",
        ),
        ("skills", "cat /m/acme/billing/refunds/SKILL.md", b"# refunds\n"),
        ("skills", "stat -c '%s %F' /m/triage/SKILL.md", b"9 regular file\n"),
    ],
)
@pytest.mark.asyncio
async def test_skills_listed_by_the_extension_read_as_files(view, line, out):
    assert await _skills(view, line) == (0, out, "")


@pytest.mark.parametrize(
    "line, code, err",
    [
        ("cat /m", 1, "cat: /m: Is a directory\n"),
        ("cat /m/triage", 1, "cat: /m/triage: Is a directory\n"),
        (
            "ls /m/resources",
            2,
            "ls: cannot access '/m/resources': No such file or directory\n",
        ),
    ],
)
@pytest.mark.asyncio
async def test_the_skills_view_holds_only_skills(line, code, err):
    assert await _skills("skills", line) == (code, b"", err)


def test_the_skills_view_describes_its_own_layout():
    vfs = MCPVFS(MCPMountConfig(url="http://127.0.0.1:1/mcp", view="skills"))
    assert "resources/" not in vfs.vfs_md
    assert "<skill>/SKILL.md" in vfs.vfs_md


def test_view_refuses_another_value():
    with pytest.raises(ValueError, match="view"):
        MCPMountConfig.model_validate(
            {"url": "http://127.0.0.1:1/mcp", "view": "tools"}
        )


def test_the_mount_refuses_auth_and_oauth_together():
    with pytest.raises(ValueError, match="set auth or oauth, not both"):
        MCPMountConfig.model_validate(
            {
                "url": "http://127.0.0.1:1/mcp",
                "auth": {"type": "bearer", "token": "t"},
                "oauth": {"client_id": "c", "client_secret": "s"},
            }
        )


@pytest.mark.asyncio
async def test_the_state_redacts_the_token():
    async with served_mcp(catalog=True) as fake:
        vfs = MCPVFS(MCPMountConfig.model_validate(fake.bearer_config()))
        state = vfs.get_state()
        await vfs.close()
    assert "fixture-token" not in str(state)
