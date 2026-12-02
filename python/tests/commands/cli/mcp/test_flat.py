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

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import replace
from unittest.mock import AsyncMock

import pytest

from mirage import Workspace
from mirage.commands.cli.mcp import mcp_cli
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.spec.types import CommandSpec
from mirage.vfs.ram import RAMVFS
from tests.fixtures.mcp_server import served_mcp


@asynccontextmanager
async def flat() -> AsyncIterator[tuple[Workspace, dict]]:
    async with served_mcp() as fake:
        config = fake.bearer_config()
        ws = Workspace({"/data": RAMVFS()})
        ws.register_cli(
            "fx", replace(await mcp_cli(config), flat=True), config
        )
        try:
            yield ws, config
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_each_tool_is_a_command_and_the_cli_name_is_not():
    async with flat() as (ws, _):
        listed = await ws.shell("list-items")
        found = await ws.shell("command -v list-items")
        under = await ws.shell("fx list-items")
    assert (listed.exit_code, listed.stdout) == (0, b"apple\nbanana\n")
    assert found.exit_code == 0
    assert under.exit_code == 127


@pytest.mark.asyncio
async def test_help_shows_the_command_its_description_and_schema():
    async with flat() as (ws, _):
        result = await ws.shell("add-item --help")
    text = result.stdout.decode()
    assert result.exit_code == 0
    assert text.startswith("usage: add-item ")
    assert "Add an item." in text
    assert "JSON arguments (schema):" in text
    assert '"required":["name"]' in text.replace(" ", "")


@pytest.mark.asyncio
async def test_skill_md_lists_each_command_with_its_description():
    async with flat() as (ws, _):
        skill = await ws.skill_md()
    assert "list-items" in skill
    assert "List the items." in skill
    assert "Every item, oldest first." not in skill
    assert "fx " not in skill


@pytest.mark.asyncio
async def test_skill_md_names_each_command_beside_another_clis_entries():
    async with flat() as (ws, _):
        ws.register_cli(
            "solo",
            CLI(
                CommandSpec(name="solo"),
                handlers={"": CLIHandler(AsyncMock())},
            ),
        )
        skill = await ws.skill_md()
    assert (
        "# Commands\n\nadd-item · echo-args · fail-always · list-items · "
        "wait-forever · solo\n\n"
    ) in skill
    assert "## Commands\n\n```text\ncommands:\n" in skill
    assert "## solo\nsolo" in skill


@pytest.mark.asyncio
async def test_a_copy_keeps_the_commands_flat():
    async with flat() as (ws, _):
        clone = await ws.copy()
        try:
            result = await clone.shell("list-items")
        finally:
            await clone.close()
    assert result.stdout == b"apple\nbanana\n"


@pytest.mark.asyncio
async def test_a_loaded_snapshot_keeps_the_commands_flat(tmp_path):
    async with flat() as (ws, config):
        path = str(tmp_path / "ws.tar")
        await ws.snapshot(path)
        loaded = await Workspace.load(path, clis={"fx": config})
        try:
            listed = await loaded.shell("list-items")
            under = await loaded.shell("fx list-items")
        finally:
            await loaded.close()
    assert listed.stdout == b"apple\nbanana\n"
    assert under.exit_code == 127
