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

import argparse
import asyncio
import re
import sqlite3
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

from pydantic import BaseModel

from mirage import (
    CLI,
    VFS,
    Argument,
    BackendClient,
    CLIHandler,
    CommandSpec,
    Context,
    FileStat,
    FileType,
    IOResult,
    MCPTool,
    PathSpec,
    UsageError,
    Workspace,
)
from mirage.io.types import materialize


class PagesConfig(BaseModel, extra="forbid"):
    path: str


class PagesClient(BackendClient):
    """The tool and mount open the same SQLite file independently."""

    def __init__(self, config: PagesConfig) -> None:
        self.path = config.path

    def create(self) -> None:
        with closing(sqlite3.connect(self.path)) as db:
            db.execute(
                "CREATE TABLE pages (name TEXT PRIMARY KEY, body BLOB NOT NULL)"
            )

    def save(self, name: str, body: bytes) -> None:
        with closing(sqlite3.connect(self.path)) as db, db:
            db.execute(
                "INSERT INTO pages VALUES (?, ?) "
                "ON CONFLICT(name) DO UPDATE SET body = excluded.body",
                (name, body),
            )

    def get(self, name: str) -> bytes:
        with closing(sqlite3.connect(self.path)) as db:
            row = db.execute(
                "SELECT body FROM pages WHERE name = ?", (name,)
            ).fetchone()
        if row is None:
            raise FileNotFoundError(name)
        return row[0]

    def entries(self) -> list[FileStat]:
        with closing(sqlite3.connect(self.path)) as db:
            return [
                FileStat(name=name, size=size, type=FileType.FILE)
                for name, size in db.execute(
                    "SELECT name, length(body) FROM pages ORDER BY name"
                )
            ]


class PagesVFS(VFS):
    """Each row under /wiki is a Markdown file."""

    client: PagesClient

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        if path.vfs_path:
            await self.stat(path)
            raise NotADirectoryError(path.virtual)
        return await asyncio.to_thread(self.client.entries)

    async def read(self, path: PathSpec) -> bytes:
        if not path.vfs_path:
            raise IsADirectoryError(path.virtual)
        return await asyncio.to_thread(self.client.get, path.vfs_path)

    async def stat(self, path: PathSpec) -> FileStat:
        if not path.vfs_path:
            return FileStat(name="/", type=FileType.DIRECTORY)
        data = await self.read(path)
        return FileStat(name=path.vfs_path, size=len(data), type=FileType.FILE)


async def save_page(
    client: PagesClient, paths: list[PathSpec], texts: list[str], ctx: Context
) -> tuple[bytes, IOResult]:
    if len(texts) != 1 or not re.fullmatch(r"[a-zA-Z0-9_-]+\.md", texts[0]):
        raise UsageError("give a single Markdown filename such as agents.md")
    if ctx.stdin is None or not (body := await materialize(ctx.stdin)):
        raise UsageError("pipe a nonempty outline into save-page")
    await asyncio.to_thread(client.save, texts[0], body)
    return f"Saved {texts[0]}\n".encode(), IOResult()


SAVE_PAGE = CLI(
    spec=CommandSpec(name="save-page", arguments=(Argument("NAME"),)),
    handlers={"": CLIHandler(fn=save_page, write=True)},
    config_model=PagesConfig,
    client=PagesClient,
)


async def demo(folder: str, live: bool) -> None:
    config = PagesConfig(path=str(Path(folder) / "wiki.db"))
    reader = PagesClient(config)
    await asyncio.to_thread(reader.create)
    ws = Workspace({"/wiki": PagesVFS(name="pages", client=reader)})
    try:
        ws.register_cli("save-page", SAVE_PAGE, config)
        source = "printf '# Overview\\n- Agents\\n- Tools\\n'"
        if live:
            await ws.add_tools(
                {
                    "deepwiki": MCPTool(
                        "https://mcp.deepwiki.com/mcp",
                        interfaces={"cli": "wiki"},
                    )
                }
            )
            source = "wiki read-wiki-structure --repo-name openai/openai-agents-python"

        for line in (
            f"{source} | save-page agents.md",
            "ls /wiki",
            "head -n 5 /wiki/agents.md",
        ):
            result = await ws.shell(line)
            if result.exit_code:
                raise RuntimeError(await result.stderr_str())
            print(await result.stdout_str(), end="")
    finally:
        await ws.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(
        description="Save a DeepWiki outline in a SQLite table."
    )
    parser.add_argument(
        "--live",
        action="store_true",
        help="Read the public DeepWiki MCP server instead of a sample outline.",
    )
    with TemporaryDirectory() as folder, asyncio.Runner() as runner:
        runner.run(demo(folder, parser.parse_args().live))
