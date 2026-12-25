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

from functools import partial

from mirage.accessor.notion import NotionAccessor
from mirage.commands.cli.builtin.ntn.api import api
from mirage.commands.cli.builtin.ntn.auth.token import token
from mirage.commands.cli.builtin.ntn.datasources.query import query
from mirage.commands.cli.builtin.ntn.datasources.resolve import resolve
from mirage.commands.cli.builtin.ntn.failure import guarded
from mirage.commands.cli.builtin.ntn.files.create import files_create
from mirage.commands.cli.builtin.ntn.files.get import files_get
from mirage.commands.cli.builtin.ntn.files.list import files_list
from mirage.commands.cli.builtin.ntn.pages.create import create
from mirage.commands.cli.builtin.ntn.pages.edit import edit
from mirage.commands.cli.builtin.ntn.pages.get import get
from mirage.commands.cli.builtin.ntn.pages.trash import trash
from mirage.commands.cli.builtin.ntn.whoami import whoami
from mirage.commands.cli.constants import CLAP_VERSION_OPTION
from mirage.commands.cli.types import CLI, CLIHandler, GroupedCommand
from mirage.commands.spec.types import Argument, CommandSpec, UsageStyle
from mirage.core.notion.config import NotionConfig

# Operand names are upstream's, verbatim: they are what the refusal for
# a missing one prints, so they are part of the grammar rather than
# documentation. Each verb names its own, which is why there is no one
# shared ID slot.
PAGE_ID = Argument("PAGE_ID")
DATA_SOURCE_ID = Argument("ID_OR_URL")
UPLOAD_ID = Argument("UPLOAD_ID")
DATABASE_ID = Argument("ID")
API_PATH = Argument("PATH", nargs="?")
API_INPUT = Argument("INPUT", nargs="*")
JSON_OUT = Argument(
    "--json", action="store_true", help="Output the raw API response as JSON"
)
PLAIN = Argument(
    "--plain",
    action="store_true",
    help="Output as tab-separated values with no headers",
)
# NOTION_API_VERSION is upstream's own environment fallback, and naming
# it here is what makes the flag real: the executor fills the value from
# the session, so a leaf reads one flag rather than a flag and a
# fallback, and a usage line counts the option as supplied the way clap
# does.
NOTION_VERSION = Argument(
    "--notion-version",
    metavar="VERSION",
    env="NOTION_API_VERSION",
    help="Override the Notion-Version header",
)
CONTENT = Argument(
    "--content",
    metavar="MARKDOWN",
    help="Markdown body (also read from stdin)",
)
# Each leaf's arguments are one clap struct, so clap's derive makes one
# group of them, members in upstream's order; one this grammar leaves out
# is named as clap prints it.
OUTPUT_GROUP = ("--json", "--plain", "--notion-version")

# The ntn program tree, matching the official Notion CLI's grammar verb
# for verb: ids are positional, `pages get` renders Markdown with a
# frontmatter title, and the REST surface that has no typed verb is
# reached through `ntn api` exactly as upstream reaches it. There is no
# `ntn blocks`/`ntn comments`/`ntn search`; those are `ntn api
# v1/blocks/...`, `ntn api v1/comments` and `ntn api v1/search`.
# Upstream's interactive and deploy verbs (`login`, `logout`, `update`,
# `workers`, `notion-as-code`, `doctor`) are out of scope for a
# virtualized CLI. Install with a NotionConfig.
NTN = CLI(
    spec=CommandSpec(
        name="ntn",
        arguments=(CLAP_VERSION_OPTION,),
        description="Notion CLI (Beta)",
        # Upstream is a clap program, so this one answers in clap's voice:
        # its help layout and its refusal for a missing operand are pinned
        # against the real binary by integ/ntn_conformance.ts.
        usage_style=UsageStyle.CLAP,
        subcommands=(
            GroupedCommand(
                name="api",
                usage_style=UsageStyle.CLAP,
                allow_abbrev=False,
                description="Call the public Notion API (beta)",
                groups=(
                    (
                        "PATH",
                        "INPUT",
                        "--data",
                        "--method",
                        "--spec",
                        "--docs",
                        "--file <PATH>",
                        "--notion-version",
                        "--help",
                    ),
                ),
                arguments=(
                    API_PATH,
                    API_INPUT,
                    Argument(
                        "-d",
                        "--data",
                        metavar="JSON|@PATH|@-",
                        help="Use a JSON string as the request body",
                    ),
                    Argument(
                        "-X",
                        "--method",
                        help="Override the inferred HTTP method",
                    ),
                    NOTION_VERSION,
                    Argument(
                        "-h",
                        "--help",
                        action="store_true",
                        help="Print API help",
                    ),
                ),
            ),
            CommandSpec(
                name="auth",
                description="Inspect authentication credentials",
                subcommands=(
                    GroupedCommand(
                        name="token",
                        description="Token display is unavailable in Mirage",
                        groups=(("--json", "--plain"),),
                        arguments=(
                            Argument(
                                "--json",
                                action="store_true",
                                help="Output as JSON",
                            ),
                            Argument(
                                "--plain",
                                action="store_true",
                                help="Output as plain text for piping",
                            ),
                        ),
                    ),
                ),
            ),
            CommandSpec(
                name="datasources",
                description="Manage data sources",
                subcommands=(
                    GroupedCommand(
                        name="query",
                        description="Query pages in a data source",
                        groups=(
                            (
                                "ID_OR_URL",
                                "--limit",
                                "--start-cursor",
                                "--sort",
                                "--filter",
                                "--filter-file",
                                "--notion-version",
                                "--json",
                                "--plain",
                            ),
                        ),
                        arguments=(
                            DATA_SOURCE_ID,
                            Argument(
                                "--limit",
                                type="int",
                                help="Maximum rows to return",
                            ),
                            Argument(
                                "--start-cursor",
                                help="Cursor to resume from",
                            ),
                            Argument(
                                "-s",
                                "--sort",
                                action="append",
                                metavar="SPEC",
                                help="'<property> [asc|desc]'",
                            ),
                            Argument(
                                "--filter",
                                metavar="JSON",
                                help="Filter as a JSON object",
                            ),
                            Argument(
                                "--filter-file",
                                type="path",
                                metavar="PATH",
                                help="Read the filter from a file",
                            ),
                            JSON_OUT,
                            PLAIN,
                            NOTION_VERSION,
                        ),
                    ),
                    GroupedCommand(
                        name="resolve",
                        description=(
                            "Resolve a Notion database ID "
                            "to its data source IDs"
                        ),
                        groups=(
                            ("ID", "--notion-version", "--json", "--plain"),
                        ),
                        arguments=(
                            DATABASE_ID,
                            JSON_OUT,
                            PLAIN,
                            NOTION_VERSION,
                        ),
                    ),
                ),
            ),
            CommandSpec(
                name="files",
                description="Manage file uploads (beta)",
                subcommands=(
                    GroupedCommand(
                        name="create",
                        description="Create a file upload from stdin or "
                        "an external URL",
                        groups=(
                            (
                                "--filename",
                                "--content-type",
                                "--external-url",
                                "--json",
                                "--plain",
                                "--notion-version",
                            ),
                        ),
                        arguments=(
                            Argument(
                                "--filename",
                                metavar="NAME",
                                help="Override the uploaded filename when "
                                "reading file bytes from stdin",
                            ),
                            Argument(
                                "--content-type",
                                metavar="MIME",
                                help="Override the uploaded MIME type",
                            ),
                            Argument(
                                "--external-url",
                                metavar="URL",
                                help="Import a publicly accessible HTTPS "
                                "file instead of reading bytes from stdin",
                            ),
                            JSON_OUT,
                            PLAIN,
                            NOTION_VERSION,
                        ),
                    ),
                    GroupedCommand(
                        name="get",
                        description="Retrieve a file upload by id",
                        groups=(
                            (
                                "UPLOAD_ID",
                                "--json",
                                "--plain",
                                "--notion-version",
                            ),
                        ),
                        arguments=(UPLOAD_ID, JSON_OUT, PLAIN, NOTION_VERSION),
                    ),
                    GroupedCommand(
                        name="list",
                        aliases=("ls",),
                        description="List file uploads",
                        groups=(OUTPUT_GROUP,),
                        arguments=(JSON_OUT, PLAIN, NOTION_VERSION),
                    ),
                ),
            ),
            CommandSpec(
                name="pages",
                description="Manage pages",
                subcommands=(
                    GroupedCommand(
                        name="get",
                        description="Retrieve a page as Markdown",
                        groups=(("PAGE_ID", "--json", "--notion-version"),),
                        arguments=(
                            PAGE_ID,
                            JSON_OUT,
                            NOTION_VERSION,
                        ),
                    ),
                    GroupedCommand(
                        name="create",
                        description="Create a page from Markdown content",
                        groups=(
                            (
                                "--parent",
                                "--content",
                                "--notion-version",
                                "--json",
                                "--plain",
                            ),
                        ),
                        arguments=(
                            CONTENT,
                            Argument(
                                "--parent",
                                help="page:<id>, database:<id>, or data-source:<id>",
                            ),
                            JSON_OUT,
                            PLAIN,
                            NOTION_VERSION,
                        ),
                    ),
                    GroupedCommand(
                        name="edit",
                        description="Edit a page's content from Markdown",
                        groups=(
                            (
                                "PAGE_ID",
                                "--content",
                                "--allow-deleting-content",
                                "--notion-version",
                                "--json",
                                "--plain",
                            ),
                        ),
                        arguments=(
                            PAGE_ID,
                            CONTENT,
                            Argument(
                                "--allow-deleting-content",
                                action="store_true",
                                help="Allow replacement to delete "
                                "protected page content",
                            ),
                            JSON_OUT,
                            PLAIN,
                            NOTION_VERSION,
                        ),
                    ),
                    GroupedCommand(
                        name="trash",
                        description="Trash a page",
                        groups=(("PAGE_ID", "--yes", "--notion-version"),),
                        arguments=(
                            PAGE_ID,
                            Argument(
                                "--yes",
                                action="store_true",
                                help="Skip the confirmation prompt",
                            ),
                            NOTION_VERSION,
                        ),
                    ),
                ),
            ),
            GroupedCommand(
                name="whoami",
                description="Show the authenticated Notion user",
                groups=(OUTPUT_GROUP,),
                arguments=(
                    JSON_OUT,
                    PLAIN,
                    NOTION_VERSION,
                ),
            ),
        ),
    ),
    handlers={
        "api": CLIHandler(fn=partial(guarded, api), write=True),
        "auth token": CLIHandler(fn=partial(guarded, token)),
        "datasources query": CLIHandler(fn=partial(guarded, query)),
        "datasources resolve": CLIHandler(fn=partial(guarded, resolve)),
        "files create": CLIHandler(
            fn=partial(guarded, files_create), write=True
        ),
        "files get": CLIHandler(fn=partial(guarded, files_get)),
        "files list": CLIHandler(fn=partial(guarded, files_list)),
        "pages get": CLIHandler(fn=partial(guarded, get)),
        "pages create": CLIHandler(fn=partial(guarded, create), write=True),
        "pages edit": CLIHandler(fn=partial(guarded, edit), write=True),
        "pages trash": CLIHandler(fn=partial(guarded, trash), write=True),
        "whoami": CLIHandler(fn=partial(guarded, whoami)),
    },
    config_model=NotionConfig,
    accessor=NotionAccessor,
)
