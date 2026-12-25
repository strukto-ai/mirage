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

import json
from collections.abc import Mapping
from unittest.mock import AsyncMock

import pytest
from pydantic import BaseModel

from mirage.commands.cli.builtin.ntn import NTN
from mirage.commands.cli.builtin.search import SEARCH
from mirage.commands.cli.mcp import MCPSource, MCPTool, build_cli
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.config import command
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.io.types import IOResult
from mirage.policy.builtin.output_cap import ALL_COMMANDS
from mirage.types import (
    FileStat,
    FileType,
    JsonValue,
    Limit,
    MountMode,
    PathSpec,
)
from mirage.utils.path import norm
from mirage.vfs.base import BaseVFS
from mirage.vfs.dify import DifyConfig, DifyVFS
from mirage.vfs.notion import NotionConfig, NotionVFS
from mirage.vfs.qdrant import QdrantConfig, QdrantVFS
from mirage.vfs.ram import RAMVFS
from mirage.vfs.sharepoint import SharePointConfig, SharePointVFS
from mirage.vfs.slack import SlackConfig, SlackVFS
from mirage.workspace import Workspace
from mirage.workspace.documentation.constants import CHANGES, INDEX_KEY


def row(markdown: str, section: str, path: str) -> str:
    """The text of one path's row in one of VFS.md's tables.

    Args:
        markdown (str): the document.
        section (str): the heading the table sits under; empty for the
            first table.
        path (str): the row's path.
    """
    body = markdown.split(section, 1)[1] if section else markdown
    return body.split(f"| `{path}` | ", 1)[1].split(" |\n", 1)[0]


@command("post", vfs="dify", spec=CommandSpec(), write=True)
async def post(accessor, paths, texts, opts):
    return None, IOResult()


NOTES = CLI(
    CommandSpec(
        name="notes",
        subcommands=(CommandSpec(name="show"), CommandSpec(name="add")),
    ),
    handlers={
        "show": CLIHandler(AsyncMock()),
        "add": CLIHandler(AsyncMock(), write=True),
    },
)


class TokenConfig(BaseModel):
    token: str


ACCOUNT = CLI(
    CommandSpec(name="acct", subcommands=(CommandSpec(name="list"),)),
    handlers={"list": CLIHandler(AsyncMock())},
    config_model=TokenConfig,
)

TOOL = CLI(
    CommandSpec(
        name="tool",
        arguments=(Argument("--token", required=True),),
        subcommands=(CommandSpec(name="run"),),
    ),
    handlers={"run": CLIHandler(AsyncMock())},
)


class DocsVFS(BaseVFS):
    """A service whose files a line reads, renames and deletes, with a
    whole-word search of its own."""

    name = "docs"
    vfs_md = "```text\n{prefix}\n  owned/\n```"
    whole_word_search = True
    search_needs_walk_limit = True

    async def readdir(self, path: PathSpec) -> list[FileStat]:
        return []

    async def stat(self, path: PathSpec) -> FileStat:
        return FileStat(name="/", type=FileType.DIRECTORY)

    async def read(
        self, path: PathSpec, offset: int = 0, size: int | None = None
    ) -> bytes:
        return b""

    async def unlink(self, path: PathSpec) -> None:
        return None

    async def rename(self, src: PathSpec, dst: PathSpec) -> None:
        return None

    async def files_containing(
        self,
        path: PathSpec,
        text: str,
        *,
        whole_word: bool,
        ignore_case: bool,
    ) -> list[PathSpec] | None:
        return None


def dify() -> DifyVFS:
    return DifyVFS(
        DifyConfig(api_key="k", base_url="https://dify.test", dataset_id="d")
    )


class TreeCopyVFS(RAMVFS):
    async def dir_copy(self, src: PathSpec, dst: PathSpec) -> None:
        store = self.accessor.store
        s, d = norm(src.mount_path), norm(dst.mount_path)
        for key in [k for k in store.dirs if k == s or k.startswith(s + "/")]:
            store.dirs.add(d + key[len(s) :])
        for key in [k for k in store.files if k.startswith(s + "/")]:
            store.files[d + key[len(s) :]] = store.files[key]


@pytest.mark.asyncio
async def test_vfs_md_opens_with_its_frontmatter():
    ws = Workspace({"/": (RAMVFS(), MountMode.WRITE)}, mode=MountMode.WRITE)
    markdown = await ws.vfs_md()
    assert markdown.startswith(
        "---\nname: workspace-filesystem\ndescription: The virtual "
        "filesystem layout of this workspace.\n---\n\n# Virtual Filesystem\n"
    )


@pytest.mark.asyncio
async def test_vfs_md_states_each_mount_mode():
    ws = Workspace(
        {
            "/": (RAMVFS(), MountMode.EXEC),
            "/data": (RAMVFS(), MountMode.READ),
            "/scratch": (RAMVFS(), MountMode.WRITE),
        },
        mode=MountMode.WRITE,
    )
    markdown = await ws.vfs_md()
    assert (
        "| Path | Description |\n| --- | --- |\n"
        "| `/` | exec |\n"
        "| `/data` | read |\n"
        "| `/dev` | write |\n"
        "| `/scratch` | write |\n" in markdown
    )


@pytest.mark.asyncio
async def test_vfs_md_names_a_vfs_only_where_it_is_more_than_plain_files():
    class Bucket(RAMVFS):
        name = "s3"

    class Searching(RAMVFS):
        name = "dropbox"

        async def files_containing(self, *args, **kwargs):
            return None

    ws = Workspace(
        {
            "/": (RAMVFS(), MountMode.WRITE),
            "/bucket": (Bucket(), MountMode.WRITE),
            "/slack": (
                SlackVFS(config=SlackConfig(token="xoxb-fake")),
                MountMode.READ,
            ),
            "/found": (Searching(), MountMode.WRITE),
        },
        mode=MountMode.WRITE,
    )
    markdown = await ws.vfs_md()
    assert "| `/bucket` | write |\n" in markdown
    assert "`s3`" not in markdown
    assert "| `/slack` | `slack`, read |\n" in markdown
    assert "| `/found` | `dropbox`, write |\n" in markdown


@pytest.mark.asyncio
async def test_vfs_md_shows_a_layout_only_where_the_vfs_has_one():
    slack = SlackVFS(config=SlackConfig(token="xoxb-fake"))
    ws = Workspace(
        {"/": (RAMVFS(), MountMode.WRITE), "/slack": (slack, MountMode.READ)},
        mode=MountMode.WRITE,
    )
    markdown = await ws.vfs_md()
    assert (
        "## VFS Layout\n\n### `/slack`\n\n```text\n/slack\n  channels/"
        in markdown
    )
    assert "### `/`\n" not in markdown


@pytest.mark.asyncio
async def test_vfs_md_reads_read_where_no_command_changes_files():
    slack = SlackVFS(config=SlackConfig(token="xoxb-fake"))
    ws = Workspace(
        {"/slack": (slack, MountMode.WRITE)},
        mode=MountMode.WRITE,
    )
    markdown = await ws.vfs_md()
    assert "| `/slack` | `slack`, read |" in markdown
    assert row(
        markdown, "## Limitations of Unix Commands for VFS", "/slack"
    ).startswith("Read only: no command changes files.")
    assert "slack send-message" not in markdown


@pytest.mark.asyncio
async def test_vfs_md_shows_the_users_own_text():
    slack = SlackVFS(config=SlackConfig(token="xoxb-fake"))
    slack.vfs_md = "{prefix}/channels holds our team's chat."
    ws = Workspace({"/slack": (slack, MountMode.READ)})
    markdown = await ws.vfs_md()
    assert "/slack/channels holds our team's chat." in markdown
    assert "<channel-name>__<channel-id>" not in markdown


@pytest.mark.asyncio
async def test_vfs_md_places_a_layout_as_markdown():
    slack = SlackVFS(config=SlackConfig(token="xoxb-fake"))
    slack.vfs_md = "Run:\n\n```sh\nls {prefix}\n```\n\n- Done."
    ws = Workspace({"/slack": (slack, MountMode.READ)})
    markdown = await ws.vfs_md()
    assert "### `/slack`\n\nRun:\n\n```sh\nls /slack\n```\n\n- Done.\n\n" in (
        markdown
    )


@pytest.mark.asyncio
async def test_vfs_md_keeps_a_layout_text_under_a_fence_forming_prefix():
    slack = SlackVFS(config=SlackConfig(token="xoxb-fake"))
    ws = Workspace({"/a\n```": (slack, MountMode.READ)})
    markdown = await ws.vfs_md()
    assert "````text\n```text\n/a\n```\n  channels/" in markdown
    assert "globs cannot escape it.\n````" in markdown


@pytest.mark.asyncio
async def test_vfs_md_keeps_a_layout_text_under_a_backtick_prefix():
    slack = SlackVFS(config=SlackConfig(token="xoxb-fake"))
    slack.vfs_md = "Run ``ls {prefix}/x`` or `ls`."
    ws = Workspace({"/mail``archive": (slack, MountMode.READ)})
    markdown = await ws.vfs_md()
    assert "```text\nRun ``ls /mail``archive/x`` or `ls`.\n```" in markdown


@pytest.mark.asyncio
async def test_vfs_md_substitutes_prefix():
    ws = Workspace(
        {"/home/zecheng/docs": (DocsVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
    )
    prompt = await ws.vfs_md()
    assert "```text\n/home/zecheng/docs\n  owned/" in prompt
    assert "{prefix}" not in prompt


@pytest.mark.asyncio
async def test_vfs_md_keeps_literal_braces():
    sharepoint = SharePointVFS(SharePointConfig(access_token="tok"))
    ws = Workspace(
        {"/sp": (sharepoint, MountMode.READ)},
        mode=MountMode.READ,
    )
    prompt = await ws.vfs_md()
    assert "/{site_name}/{library_name}/{path_to_file}" in prompt
    assert "{prefix}" not in prompt


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("head", "program", "note"),
    [
        (None, None, None),
        ("notion", "mcp", None),
        ("ntn", "mcp", None),
        ("ntn", "ntn", "`ntn pages get <page-id>`"),
        ("work", "ntn", "`work pages get <page-id>`"),
        ("w{prefix}$&", "ntn", "`w{prefix}$& pages get <page-id>`"),
    ],
)
async def test_vfs_md_names_a_companion_cli_only_as_installed(
    head: str | None, program: str | None, note: str | None
):
    ws = Workspace(
        {"/notion": (NotionVFS(NotionConfig(api_key="k")), MountMode.READ)}
    )
    if program == "ntn":
        ws.register_cli(head, NTN, {"api_key": "k"})
    elif program == "mcp":
        mcp = build_cli(MCPSource(title="Notion", tools=(_issue_tool(0),)))
        ws.register_cli(head, mcp, {"url": "http://x/mcp"})
    markdown = await ws.vfs_md()
    assert "data_source.json" in markdown
    if note is None:
        assert "pages get" not in markdown
    else:
        assert note in markdown
        assert markdown.count("pages get") == 1


@pytest.mark.asyncio
async def test_vfs_md_says_what_each_path_supports():
    slack = SlackVFS(config=SlackConfig(token="xoxb-fake"))
    ws = Workspace(
        {
            "/": (RAMVFS(), MountMode.WRITE),
            "/data": (RAMVFS(), MountMode.READ),
            "/docs": (DocsVFS(), MountMode.WRITE),
            "/slack": (slack, MountMode.READ),
        },
        mode=MountMode.WRITE,
    )
    markdown = await ws.vfs_md()
    supported = "## Supported Unix Commands for VFS"
    limits = "## Limitations of Unix Commands for VFS"
    assert row(markdown, supported, "/") == "Almost all Unix commands."
    assert row(markdown, supported, "/docs") == (
        "Commands that read files (`ls`, `cat`, `grep`, `find`, `jq` and "
        "the rest), and `mv`, `rm` and `unlink`. `grep -r` and `rg` with `-w` or `-x` "
        "ask `docs` which files may match."
    )
    assert row(markdown, limits, "/data").startswith(
        "Read only: no command changes files."
    )
    assert row(markdown, limits, "/docs").startswith(
        "Not supported: `>`, `>>`, `tee`, `tee -a`, `touch` of a new file, "
        "`cp`, `cp -r`, `mkdir`, `rm -r`, `rmdir`, `truncate`, `sed -i`. "
        "For substring searches, `grep -r` and `rg` read every file."
    )
    assert "`slack` answers only for `channels/*/*/chat.jsonl`" in row(
        markdown, limits, "/slack"
    )
    assert row(markdown, limits, "/").endswith(
        "`grep -r`, `find` and `du` stop after 10000 files; a glob matching "
        "more, `tar -c`, `cp -r` and `rm -r` are refused."
    )


# VFS.md describes the Unix commands; a CLI is SKILL.md's.
@pytest.mark.asyncio
async def test_vfs_md_leaves_out_a_cli_over_the_mount():
    qdrant = QdrantVFS(
        QdrantConfig(collection="c", group_by=["label"], id_field="id")
    )
    ws = Workspace({"/vectors": (qdrant, MountMode.READ)})
    ws.register_cli("search", SEARCH)
    assert "search" not in await ws.vfs_md()


@pytest.mark.asyncio
async def test_vfs_md_names_no_command_the_profile_denies():
    ws = Workspace(
        {"/": (RAMVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        profiles={
            "default": {
                "commands": {"rm": "deny", "grep": "deny", "tree": "deny"}
            }
        },
    )
    markdown = await ws.vfs_md()
    assert "`rm`" not in markdown
    assert "`rm -r`" not in markdown
    assert "`rmdir`" in markdown
    assert "`grep" not in markdown
    assert "tree" not in markdown
    assert "`find` and `du` stop after" in markdown


@pytest.mark.asyncio
async def test_vfs_md_names_each_search_command_the_profile_allows():
    ws = Workspace(
        {"/docs": (DocsVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        profiles={"default": {"commands": {"rg": "deny"}}},
    )
    markdown = await ws.vfs_md()
    assert "`rg`" not in markdown
    assert (
        "`grep -r` with `-w` or `-x` asks `docs` which files may match."
        in markdown
    )
    assert "For substring searches, `grep -r` reads every file." in markdown


@pytest.mark.asyncio
async def test_vfs_md_follows_a_rule_written_for_paths():
    ws = Workspace(
        {
            "/": (RAMVFS(), MountMode.WRITE),
            "/data": (RAMVFS(), MountMode.WRITE),
        },
        mode=MountMode.WRITE,
        profiles={
            "default": {
                "commands": {"rm": {"decision": "deny", "paths": ["/data/*"]}}
            }
        },
    )
    markdown = await ws.vfs_md()
    supported = "## Supported Unix Commands for VFS"
    assert row(markdown, supported, "/") == "Almost all Unix commands."
    assert "`rm`" not in row(markdown, supported, "/data")
    assert "`mv`" in row(markdown, supported, "/data")


@pytest.mark.asyncio
async def test_vfs_md_summarizes_nothing_for_an_allow_list():
    ws = Workspace(
        {"/": (RAMVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        profiles={"default": {"commands": {"*": "deny", "cat": "allow"}}},
    )
    markdown = await ws.vfs_md()
    assert row(markdown, "## Supported Unix Commands for VFS", "/") == (
        "Commands that read files (`cat` and the rest), and `>` and `>>`."
    )


@pytest.mark.asyncio
async def test_vfs_md_counts_a_command_an_option_only_tightens():
    ws = Workspace(
        {"/docs": (DocsVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        profiles={
            "default": {
                "commands": {
                    "*": "deny",
                    "cat": "allow",
                    "rm": {"*": "allow", "-r": "deny"},
                }
            }
        },
    )
    markdown = await ws.vfs_md()
    assert "| `/docs` | `docs`, write |" in markdown
    assert row(markdown, "## Supported Unix Commands for VFS", "/docs") == (
        "Commands that read files (`cat` and the rest), and `rm`."
    )


@pytest.mark.asyncio
async def test_vfs_md_names_no_option_the_tree_denies():
    ws = Workspace(
        {"/docs": (DocsVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        profiles={
            "default": {
                "commands": {
                    "*": "deny",
                    "cat": "allow",
                    "grep": {"*": "allow", "-r": "deny"},
                }
            }
        },
    )
    assert "`grep -r`" not in await ws.vfs_md()


@pytest.mark.asyncio
async def test_vfs_md_lists_only_permitted_word_and_line_flags():
    ws = Workspace(
        {"/docs": (DocsVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        profiles={
            "default": {
                "commands": {
                    "grep": {"-r": {"-w": "deny"}},
                    "rg": {"-x": "deny"},
                }
            }
        },
    )
    markdown = await ws.vfs_md()
    supported = row(markdown, "## Supported Unix Commands for VFS", "/docs")
    assert "`grep -r` with `-x` asks `docs`" in supported
    assert "`rg` with `-w` asks `docs`" in supported
    assert "`-w` or `-x`" not in supported


@pytest.mark.asyncio
async def test_vfs_md_omits_indexed_search_when_both_flags_are_denied():
    ws = Workspace(
        {"/docs": (DocsVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        profiles={
            "default": {
                "commands": {
                    "grep": {"-r": {"-w": "deny", "-x": "deny"}},
                    "rg": {"-w": "deny", "-x": "deny"},
                }
            }
        },
    )
    markdown = await ws.vfs_md()
    supported = row(markdown, "## Supported Unix Commands for VFS", "/docs")
    limits = row(markdown, "## Limitations of Unix Commands for VFS", "/docs")
    assert "`grep`" in supported
    assert "which files may match" not in supported
    assert "For substring searches" not in limits


@pytest.mark.asyncio
async def test_vfs_md_counts_a_writer_of_the_mounts_own():
    ws = Workspace({"/kb": (dify(), MountMode.WRITE)}, mode=MountMode.WRITE)
    ws.mount("/kb").register_commands([post])
    markdown = await ws.vfs_md()
    assert "| `/kb` | `dify`, write |" in markdown
    assert "`post`" in row(
        markdown, "## Supported Unix Commands for VFS", "/kb"
    )
    assert row(
        markdown, "## Limitations of Unix Commands for VFS", "/kb"
    ).startswith("No Unix command changes files.")


@pytest.mark.asyncio
async def test_vfs_md_names_no_writer_of_a_read_only_mount():
    ws = Workspace({"/kb": (dify(), MountMode.READ)})
    ws.mount("/kb").register_commands([post])
    markdown = await ws.vfs_md()
    assert "`post`" not in row(
        markdown, "## Supported Unix Commands for VFS", "/kb"
    )


@pytest.mark.asyncio
async def test_vfs_md_reads_a_tree_leaf_by_leaf():
    ws = Workspace(
        {"/kb": (dify(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        profiles={
            "default": {
                "commands": {
                    "*": "deny",
                    "cat": "allow",
                    "notes": {"show": "allow"},
                }
            }
        },
    )
    ws.mount("/kb").register_commands([NOTES])
    markdown = await ws.vfs_md()
    assert "| `/kb` | `dify`, read |" in markdown
    assert "`notes`" in row(
        markdown, "## Supported Unix Commands for VFS", "/kb"
    )


@pytest.mark.asyncio
async def test_vfs_md_counts_unlink_as_a_change():
    ws = Workspace(
        {"/docs": (DocsVFS(), MountMode.WRITE)},
        mode=MountMode.WRITE,
        profiles={
            "default": {
                "commands": {"*": "deny", "cat": "allow", "unlink": "allow"}
            }
        },
    )
    markdown = await ws.vfs_md()
    assert "| `/docs` | `docs`, write |" in markdown
    assert row(markdown, "## Supported Unix Commands for VFS", "/docs") == (
        "Commands that read files (`cat` and the rest), and `unlink`."
    )


@pytest.mark.asyncio
async def test_vfs_md_describes_each_path_shown_with_its_own_mode():
    ws = Workspace(
        {
            "/": (RAMVFS(), MountMode.WRITE),
            "/data": (RAMVFS(), MountMode.WRITE),
        },
        mode=MountMode.WRITE,
    )
    await ws.set_session_profile(
        ws.default_session_id, {"paths": {"show": {"/data/public": "r"}}}
    )
    markdown = await ws.vfs_md()
    assert row(
        markdown, "## Limitations of Unix Commands for VFS", "/data/public"
    ).startswith("Read only: no command changes files.")
    assert row(
        markdown, "## Supported Unix Commands for VFS", "/data/public"
    ).startswith("Commands that read files")
    await ws.close()


@pytest.mark.asyncio
async def test_vfs_md_names_no_search_a_mount_turned_off():
    limits = {ALL_COMMANDS: Limit(walk_limit=-1)}
    ws = Workspace(
        {"/docs": (DocsVFS(), MountMode.READ, limits)},
        mode=MountMode.READ,
    )
    assert "search" not in await ws.vfs_md()


@pytest.mark.asyncio
async def test_skill_md_lists_the_clis_the_profile_allows():
    ws = Workspace(
        {"/": (RAMVFS(), MountMode.WRITE)},
        profiles={"default": {"commands": {"hidden": "deny"}}},
    )
    for name in ("shown", "hidden"):
        ws.register_cli(
            name,
            CLI(
                CommandSpec(
                    name=name,
                    subcommands=(CommandSpec(name="a"), CommandSpec(name="b")),
                ),
                handlers={
                    "a": CLIHandler(AsyncMock()),
                    "b": CLIHandler(AsyncMock()),
                },
            ),
        )
    skill = await ws.skill_md()
    assert skill == (
        "---\nname: workspace-commands\ndescription: The CLIs registered "
        "in this workspace and how to call them.\n---\n\n"
        f"# Commands\n\n{INDEX_KEY}\n\nshown (2): a b\n"
    )


def drive() -> CLI:
    return CLI(
        CommandSpec(
            name="drv",
            subcommands=(
                CommandSpec(
                    name="files",
                    subcommands=(
                        CommandSpec(name="list"),
                        CommandSpec(name="delete"),
                    ),
                ),
                CommandSpec(name="about"),
            ),
        ),
        handlers={
            "files list": CLIHandler(AsyncMock()),
            "files delete": CLIHandler(AsyncMock()),
            "about": CLIHandler(AsyncMock()),
        },
    )


@pytest.mark.asyncio
async def test_skill_md_lists_a_nested_cli_by_its_first_level():
    ws = Workspace({"/": (RAMVFS(), MountMode.WRITE)})
    ws.register_cli("drv", drive())
    skill = await ws.skill_md()
    assert skill.endswith("\n\ndrv (2): files about\n")
    assert (await ws.shell("drv files --help")).exit_code == 0


@pytest.mark.asyncio
async def test_skill_md_lists_only_a_first_level_leading_to_an_allowed_leaf():
    ws = Workspace(
        {"/": (RAMVFS(), MountMode.WRITE)},
        profiles={"default": {"commands": {"drv": {"about": "deny"}}}},
    )
    ws.register_cli("drv", drive())
    assert (await ws.skill_md()).endswith("\n\ndrv (1): files\n")


@pytest.mark.asyncio
async def test_skill_md_lists_a_first_level_with_any_allowed_leaf_under_it():
    ws = Workspace(
        {"/": (RAMVFS(), MountMode.WRITE)},
        profiles={
            "default": {"commands": {"drv": {"files": {"delete": "deny"}}}}
        },
    )
    ws.register_cli("drv", drive())
    assert (await ws.skill_md()).endswith("\n\ndrv (2): files about\n")


@pytest.mark.asyncio
async def test_skill_md_indexes_a_leaf_the_profile_allows_and_its_help_answers():
    ws = Workspace(
        {"/": (RAMVFS(), MountMode.WRITE)},
        profiles={
            "default": {"commands": {"*": "deny", "drv": {"about": "allow"}}}
        },
    )
    ws.register_cli("drv", drive())
    assert (await ws.skill_md()).endswith("\n\ndrv (1): about\n")
    assert (await ws.shell("drv about --help")).exit_code == 0


@pytest.mark.asyncio
async def test_skill_md_keeps_the_pages_where_a_listed_name_refuses_help():
    ws = Workspace(
        {"/": (RAMVFS(), MountMode.WRITE)},
        profiles={
            "default": {
                "commands": {"*": "deny", "drv": {"files": {"list": "allow"}}}
            }
        },
    )
    ws.register_cli("drv", drive())
    skill = await ws.skill_md()
    assert (await ws.shell("drv files --help")).exit_code != 0
    assert "# Available commands" in skill
    assert "## `drv files list`" in skill
    assert "delete" not in skill and "about" not in skill


def gws() -> CLI:
    leaf = {
        "drive list": CLIHandler(AsyncMock()),
        "drive delete": CLIHandler(AsyncMock()),
    }
    spec = CommandSpec(
        name="gws",
        arguments=(Argument("--format"),),
        subcommands=(
            CommandSpec(
                name="drive",
                subcommands=(
                    CommandSpec(name="list", description="List files."),
                    CommandSpec(name="delete", description="Delete one."),
                ),
            ),
        ),
    )
    return CLI(spec, handlers=leaf)


@pytest.mark.asyncio
async def test_skill_md_keeps_the_path_to_an_allowed_leaf():
    ws = Workspace(
        {"/": (RAMVFS(), MountMode.WRITE)},
        profiles={
            "default": {
                "commands": {"*": "deny", "gws": {"drive": {"list": "allow"}}}
            }
        },
    )
    ws.register_cli("gws", gws())
    skill = await ws.skill_md()
    assert "## `gws`\n" in skill
    assert "## `gws drive`\n" in skill
    assert "## `gws drive list`" in skill
    assert "delete" not in skill


@pytest.mark.asyncio
async def test_skill_md_keeps_a_leaf_its_tree_allows():
    ws = Workspace(
        {"/": (RAMVFS(), MountMode.WRITE)},
        profiles={
            "default": {
                "commands": {
                    "*": "deny",
                    "gws": {"drive": {"list": "allow"}},
                }
            }
        },
    )
    ws.register_cli("gws", gws())
    skill = await ws.skill_md()
    assert "## `gws drive list`" in skill
    assert "delete" not in skill


@pytest.mark.asyncio
async def test_skill_md_keeps_the_options_of_a_group_above_an_allowed_leaf():
    ws = Workspace(
        {"/": (RAMVFS(), MountMode.WRITE)},
        profiles={
            "default": {"commands": {"*": "deny", "tool": {"run": "allow"}}}
        },
    )
    ws.register_cli("tool", TOOL)
    skill = await ws.skill_md()
    assert "## `tool`\n" in skill
    assert "--token" in skill
    assert "## `tool run`" in skill


@pytest.mark.asyncio
async def test_skill_md_names_no_service_cli_a_path_hiding_profile_leaves_out():
    ws = Workspace(
        {"/": (RAMVFS(), MountMode.WRITE)},
        profiles={
            "default": {
                "paths": {"hide": ["/vault"]},
                "commands": {"*": "allow"},
            }
        },
    )
    ws.register_cli("acct", ACCOUNT, {"token": "t"})
    assert (await ws.skill_md()).endswith("No CLIs are registered.\n")


@pytest.mark.asyncio
async def test_skill_md_stops_at_the_page_of_a_command_that_answers_help():
    ws = Workspace({"/": (RAMVFS(), MountMode.WRITE)})
    ws.register_cli("gws", gws())
    skill = await ws.skill_md()
    assert "## `gws`\n" in skill
    assert "drive" in skill
    assert "## `gws drive" not in skill


@pytest.mark.asyncio
async def test_skill_md_keeps_the_page_of_a_subcommand_with_no_help():
    ws = Workspace({"/": (RAMVFS(), MountMode.WRITE)})
    ws.register_cli(
        "tool",
        CLI(
            CommandSpec(
                name="tool",
                arguments=(Argument("--format"),),
                subcommands=(
                    CommandSpec(
                        name="group",
                        subcommands=(
                            CommandSpec(
                                name="raw",
                                description="Takes anything.",
                                add_help=False,
                            ),
                            CommandSpec(
                                name="plain", description="Takes nothing."
                            ),
                        ),
                    ),
                ),
            ),
            handlers={
                "group raw": CLIHandler(AsyncMock()),
                "group plain": CLIHandler(AsyncMock()),
            },
        ),
    )
    skill = await ws.skill_md()
    assert "## `tool group raw`" in skill
    assert "## `tool group`\n" not in skill
    assert "## `tool group plain`" not in skill


@pytest.mark.asyncio
async def test_skill_md_keeps_the_pages_of_a_cli_with_a_child_that_takes_no_help():
    ws = Workspace({"/": (RAMVFS(), MountMode.WRITE)})
    ws.register_cli(
        "tool",
        CLI(
            CommandSpec(
                name="tool",
                subcommands=(
                    CommandSpec(name="raw", add_help=False),
                    CommandSpec(name="plain"),
                ),
            ),
            handlers={
                "raw": CLIHandler(AsyncMock()),
                "plain": CLIHandler(AsyncMock()),
            },
        ),
    )
    skill = await ws.skill_md()
    assert "# Available commands" in skill
    assert "## `tool raw`" in skill
    assert "tool (" not in skill


@pytest.mark.asyncio
async def test_skill_md_keeps_the_pages_where_the_profile_refuses_help():
    ws = Workspace(
        {"/": (RAMVFS(), MountMode.WRITE)},
        profiles={"default": {"commands": {"drv": {"about": {"-*": "deny"}}}}},
    )
    ws.register_cli("drv", drive())
    assert (await ws.shell("drv about --help")).exit_code != 0
    skill = await ws.skill_md()
    assert "## `drv about`" in skill
    assert "drv (" not in skill


@pytest.mark.asyncio
async def test_skill_md_keeps_the_pages_where_a_deeper_subcommand_takes_no_help():
    ws = Workspace({"/": (RAMVFS(), MountMode.WRITE)})
    ws.register_cli(
        "tool",
        CLI(
            CommandSpec(
                name="tool",
                subcommands=(
                    CommandSpec(
                        name="group",
                        subcommands=(
                            CommandSpec(name="raw", add_help=False),
                            CommandSpec(name="plain"),
                        ),
                    ),
                ),
            ),
            handlers={
                "group raw": CLIHandler(AsyncMock()),
                "group plain": CLIHandler(AsyncMock()),
            },
        ),
    )
    skill = await ws.skill_md()
    assert "## `tool group raw`" in skill
    assert "tool (" not in skill


@pytest.mark.asyncio
async def test_skill_md_stops_below_the_top_where_the_profile_allows_a_group():
    ws = Workspace(
        {"/": (RAMVFS(), MountMode.WRITE)},
        profiles={
            "default": {"commands": {"*": "deny", "gws": {"drive": "allow"}}}
        },
    )
    ws.register_cli("gws", gws())
    skill = await ws.skill_md()
    assert "## `gws`\n" in skill
    assert "## `gws drive`\n" in skill
    assert "## `gws drive list`" not in skill


@pytest.mark.asyncio
async def test_skill_md_lists_no_denied_subcommand():
    ws = Workspace(
        {"/": (RAMVFS(), MountMode.WRITE)},
        profiles={
            "default": {
                "commands": {
                    "*": "deny",
                    "gws": {"drive": {"*": "allow", "delete": "deny"}},
                }
            }
        },
    )
    ws.register_cli("gws", gws())
    skill = await ws.skill_md()
    assert "## `gws drive`" in skill
    assert "delete" not in skill.lower()


@pytest.mark.asyncio
async def test_skill_md_says_when_no_cli_is_registered():
    ws = Workspace({"/": (RAMVFS(), MountMode.WRITE)})
    assert (await ws.skill_md()).endswith("No CLIs are registered.\n")


@pytest.mark.asyncio
async def test_skill_md_keeps_the_page_of_a_cli_whose_root_takes_options():
    ws = Workspace({"/": (RAMVFS(), MountMode.WRITE)})
    ws.register_cli("tool", TOOL)
    assert await ws.skill_md() == (
        "---\nname: workspace-commands\ndescription: The CLIs registered "
        "in this workspace and how to call them.\n---\n\n"
        "# Available commands\n\n"
        "These commands are registered with this shell; `--help` after a "
        "command or subcommand shows its usage.\n\n"
        "## `tool`\n\n```text\nusage: tool --token TOKEN [-h] {run} ...\n\n"
        "commands:\n  run\n\noptions:\n  --token TOKEN  (required)\n"
        "  -h, --help     Show this help and exit\n```\n"
    )


def _flags_cli(tools: int) -> CLI:
    return build_cli(
        MCPSource(
            title="Issues",
            tools=tuple(_issue_tool(i) for i in range(tools)),
        )
    )


@pytest.mark.asyncio
async def test_skill_md_gives_index_lines_beside_the_pages_of_other_clis():
    ws = Workspace(
        {"/": (RAMVFS(), MountMode.WRITE)},
        profiles={"default": {"commands": {"fx": {"issue-action-1": "deny"}}}},
    )
    ws.register_cli("fx", _flags_cli(3), {"url": "http://x/mcp"})
    ws.register_cli("tool", TOOL)
    skill = await ws.skill_md()
    assert (
        f"# Commands\n\n{INDEX_KEY}\n\n"
        "fx (2): issue-action-0 issue-action-2\n\n"
        "## `tool`\n\n```text\nusage: tool"
    ) in skill


@pytest.mark.asyncio
async def test_skill_md_gives_a_cli_one_line_however_many_tools_it_has():
    ws = Workspace({"/": (RAMVFS(), MountMode.WRITE)})
    ws.register_cli("fx", _flags_cli(200), {"url": "http://x/mcp"})
    skill = await ws.skill_md()
    line = skill.rstrip("\n").rsplit("\n", 1)[1]
    assert line.startswith("fx (200): issue-action-0 issue-action-1 ")
    assert "--field-0" not in skill


SETUP = "echo hello > /m/f; mkdir /m/d0 /m/d1; echo x > /m/d1/a"
RUNS = {
    "`>`": "echo hi > /m/n",
    "`>>`": "echo hi >> /m/f",
    "`tee`": "echo hi | tee /m/t",
    "`tee -a`": "echo hi | tee -a /m/f",
    "`touch` of a new file": "touch /m/new",
    "`cp`": "cp /m/f /m/c",
    "`cp -r`": "cp -r /m/d1 /m/d3",
    "`mkdir`": "mkdir /m/d",
    "`mv`": "mv /m/f /m/g",
    "`rm`": "rm /m/f",
    "`unlink`": "unlink /m/f",
    "`rm -r`": "rm -r /m/d1",
    "`rmdir`": "rmdir /m/d0",
    "`truncate`": "truncate -s 0 /m/f",
    "`sed -i`": "sed -i s/h/j/ /m/f",
}


async def seeded(
    ops: tuple[str, ...],
    kind: type[RAMVFS] = RAMVFS,
    profile: Mapping[str, JsonValue] | None = None,
) -> Workspace:
    filled = RAMVFS()
    seed = Workspace({"/m": (filled, MountMode.WRITE)})
    assert (await seed.shell(SETUP)).exit_code == 0
    partial = type(
        "Partial", (kind,), {op: getattr(BaseVFS, op) for op in ops}
    )()
    partial._store = filled._store
    partial.accessor = filled.accessor
    return Workspace(
        {"/m": (partial, MountMode.WRITE)},
        mode=MountMode.WRITE,
        profiles={} if profile is None else {"default": profile},
    )


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "ops",
    [
        (),
        ("write",),
        ("write", "append", "pwrite", "truncate"),
        ("mkdir",),
        ("unlink",),
        ("rmdir",),
        ("rm_r",),
        ("rmdir", "rm_r"),
        ("rename",),
    ],
)
async def test_vfs_md_says_what_each_command_runs_on(ops):
    assert [c.label for c in CHANGES] == list(RUNS)
    markdown = await (await seeded(ops)).vfs_md()
    limits = row(markdown, "## Limitations of Unix Commands for VFS", "/m")
    missing = (
        limits.split("Not supported: ", 1)[1].split(".", 1)[0].split(", ")
        if "Not supported: " in limits
        else []
    )
    for label, line in RUNS.items():
        result = await (await seeded(ops)).shell(line)
        assert (result.exit_code == 0) == (label not in missing), (label, ops)


@pytest.mark.asyncio
async def test_vfs_md_says_cp_r_copies_a_whole_tree_in_one_call():
    ws = await seeded(("mkdir",), TreeCopyVFS)
    limits = row(
        await ws.vfs_md(), "## Limitations of Unix Commands for VFS", "/m"
    )
    assert limits.startswith("Not supported: `mkdir`. ")
    assert (await ws.shell("cp -r /m/d1 /m/d3")).exit_code == 0
    assert (await ws.shell("cat /m/d3/a")).stdout == b"x\n"


@pytest.mark.asyncio
async def test_vfs_md_judges_tee_a_by_its_own_ops():
    ws = await seeded(
        ("write",),
        profile={"commands": {"*": "deny", "cat": "allow", "tee": "allow"}},
    )
    markdown = await ws.vfs_md()
    assert "`tee -a`" in row(
        markdown, "## Supported Unix Commands for VFS", "/m"
    )
    assert row(
        markdown, "## Limitations of Unix Commands for VFS", "/m"
    ).startswith("Not supported: `>`, `tee`. ")


@pytest.mark.asyncio
async def test_vfs_md_counts_rm_r_on_a_file_where_only_unlink_works():
    ws = await seeded(
        ("write", "append", "rmdir", "rm_r"),
        profile={"commands": {"*": "deny", "cat": "allow", "rm": "allow"}},
    )
    assert row(await ws.vfs_md(), "", "/m") == "write"
    assert (await ws.shell("rm -r /m/f")).exit_code == 0


def _issue_tool(i: int) -> MCPTool:
    fields = {
        f"field_{k}": {
            "type": "string",
            "description": f"The {k}th field of the issue, as the API spells it.",
        }
        for k in range(6)
    }
    return MCPTool(
        name=f"issue_action_{i}",
        description=f"Do action {i} on an issue.\nWhen to use action {i}.",
        input_schema={"type": "object", "properties": fields},
        annotations={"readOnlyHint": i % 2 == 0},
    )


@pytest.mark.asyncio
async def test_an_mcp_cli_costs_the_skill_about_its_tool_list():
    tools = tuple(_issue_tool(i) for i in range(20))
    listed = json.dumps(
        [
            {
                "name": t.name,
                "description": t.description,
                "inputSchema": t.input_schema,
                "annotations": t.annotations,
            }
            for t in tools
        ],
        separators=(",", ":"),
    )
    ws = Workspace({"/": (RAMVFS(), MountMode.WRITE)})
    ws.register_cli(
        "fx",
        build_cli(MCPSource(title="Issues", tools=tools)),
        {"url": "http://x/mcp", "auth": {"type": "bearer", "token": "s3cr3t"}},
    )
    skill = await ws.skill_md()
    assert len(skill.encode()) <= 1.35 * len(listed.encode())
    assert "s3cr3t" not in skill


@pytest.mark.asyncio
async def test_the_skill_names_only_the_mcp_tools_a_profile_allows():
    tools = tuple(_issue_tool(i) for i in range(3))
    ws = Workspace(
        {"/": (RAMVFS(), MountMode.WRITE)},
        profiles={"default": {"commands": {"fx": {"issue-action-1": "deny"}}}},
    )
    ws.register_cli(
        "fx",
        build_cli(MCPSource(title="Issues", tools=tools)),
        {"url": "http://x/mcp"},
    )
    skill = await ws.skill_md()
    assert "issue-action-0" in skill
    assert "issue-action-1" not in skill
    assert (await ws.shell("fx issue-action-0 --help")).exit_code == 0
