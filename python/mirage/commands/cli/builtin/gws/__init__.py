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

from mirage.commands.cli.builtin.gws.api import (
    DRY_RUN,
    api_groups,
    api_handlers,
)
from mirage.commands.cli.builtin.gws.docs.write import write as docs_write
from mirage.commands.cli.builtin.gws.format import GwsCommandRoot
from mirage.commands.cli.builtin.gws.gmail.forward import forward
from mirage.commands.cli.builtin.gws.gmail.read import read
from mirage.commands.cli.builtin.gws.gmail.reply import reply
from mirage.commands.cli.builtin.gws.gmail.reply_all import reply_all
from mirage.commands.cli.builtin.gws.gmail.send import send
from mirage.commands.cli.builtin.gws.gmail.triage import triage
from mirage.commands.cli.builtin.gws.sheets.append import (
    append as sheets_append,
)
from mirage.commands.cli.builtin.gws.sheets.read import read as sheets_read
from mirage.commands.cli.constants import VERSION_OPTION
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.spec.types import Argument, CommandSpec, UsageStyle
from mirage.core.google.api_client import GoogleApiClient
from mirage.core.google.client import TokenManager
from mirage.core.google.config import GoogleConfig


def google_api_client(config: GoogleConfig) -> GoogleApiClient:
    """The install's client: one token manager for every line.

    Args:
        config (GoogleConfig): the install's validated config.
    """
    return GoogleApiClient(config, TokenManager(config))


# What every Gmail sending verb takes besides its message, as upstream
# spells it.
EXTRAS = (
    Argument("--cc", metavar="EMAILS", help="CC addresses, comma-separated"),
    Argument("--bcc", metavar="EMAILS", help="BCC addresses, comma-separated"),
    Argument(
        "-a",
        "--attach",
        type="path",
        action="append",
        help="Attach a file",
        metavar="PATH",
    ),
)
MORE_TO = Argument(
    "--to", metavar="EMAILS", help="More To addresses, comma-separated"
)

HELPER_FORMAT = Argument(
    "--format",
    help="Accept a gws output format. This helper always prints JSON.",
)

GWS = CLI(
    spec=GwsCommandRoot(
        name="gws",
        arguments=(VERSION_OPTION,),
        description="gws — Google Workspace CLI",
        usage_style=UsageStyle.CLAP,
        subcommands=(
            CommandSpec(
                name="drive",
                description="Google Drive API commands",
                subcommands=api_groups("drive"),
            ),
            CommandSpec(
                name="sheets",
                description="Google Sheets API commands",
                subcommands=api_groups("sheets")
                + (
                    CommandSpec(
                        name="+read",
                        allow_abbrev=False,
                        description="Read a cell range",
                        arguments=(
                            DRY_RUN,
                            HELPER_FORMAT,
                            Argument(
                                "--spreadsheet", metavar="ID", required=True
                            ),
                            Argument("--range", required=True),
                        ),
                    ),
                    CommandSpec(
                        name="+append",
                        allow_abbrev=False,
                        description="Append rows to a spreadsheet",
                        arguments=(
                            DRY_RUN,
                            HELPER_FORMAT,
                            Argument(
                                "--spreadsheet", metavar="ID", required=True
                            ),
                            Argument(
                                "--values", help="Append a comma-separated row"
                            ),
                            Argument(
                                "--json-values",
                                metavar="JSON",
                                help=(
                                    "Append a JSON array of strings or rows of strings"
                                ),
                            ),
                        ),
                    ),
                ),
            ),
            CommandSpec(
                name="docs",
                description="Google Docs API commands",
                subcommands=api_groups("docs")
                + (
                    CommandSpec(
                        name="+write",
                        allow_abbrev=False,
                        description="Append text to a document",
                        arguments=(
                            DRY_RUN,
                            HELPER_FORMAT,
                            Argument(
                                "--document", metavar="ID", required=True
                            ),
                            Argument("--text", required=True),
                        ),
                    ),
                ),
            ),
            CommandSpec(
                name="slides",
                description="Google Slides API commands",
                subcommands=api_groups("slides"),
            ),
            CommandSpec(
                name="calendar",
                description="Google Calendar API commands",
                subcommands=api_groups("calendar"),
            ),
            CommandSpec(
                name="forms",
                description="Google Forms API commands",
                subcommands=api_groups("forms"),
            ),
            CommandSpec(
                name="people",
                description="Google People API commands",
                subcommands=api_groups("people"),
            ),
            CommandSpec(
                name="gmail",
                description="Google Gmail API commands",
                subcommands=api_groups("gmail")
                + (
                    CommandSpec(
                        name="+send",
                        allow_abbrev=False,
                        description="Send a new email via Gmail",
                        arguments=(
                            DRY_RUN,
                            Argument("--to", metavar="EMAILS", required=True),
                            Argument("--subject", required=True),
                            Argument("--body", metavar="TEXT", required=True),
                            *EXTRAS,
                        ),
                    ),
                    CommandSpec(
                        name="+read",
                        allow_abbrev=False,
                        description="Read a message body or include its headers",
                        arguments=(
                            Argument(
                                "--id",
                                required=True,
                                help="The Gmail message ID to read",
                            ),
                            Argument(
                                "--headers",
                                action="store_true",
                                help="Include From, To, Subject and Date",
                            ),
                            Argument(
                                "--format",
                                metavar="format",
                                choices=("text", "json"),
                                help="Output format (default: text)",
                            ),
                            Argument(
                                "--html",
                                action="store_true",
                                help="Return the HTML body",
                            ),
                            DRY_RUN,
                        ),
                    ),
                    CommandSpec(
                        name="+reply",
                        allow_abbrev=False,
                        description=(
                            "Reply to the sender of a Gmail message "
                            "(excludes CC)"
                        ),
                        arguments=(
                            DRY_RUN,
                            Argument(
                                "--message-id", metavar="ID", required=True
                            ),
                            Argument("--body", metavar="TEXT", required=True),
                            MORE_TO,
                            *EXTRAS,
                        ),
                    ),
                    CommandSpec(
                        name="+reply-all",
                        allow_abbrev=False,
                        description="Reply to a Gmail message including all "
                        "recipients (To+CC)",
                        arguments=(
                            DRY_RUN,
                            Argument(
                                "--message-id", metavar="ID", required=True
                            ),
                            Argument("--body", metavar="TEXT", required=True),
                            MORE_TO,
                            *EXTRAS,
                        ),
                    ),
                    CommandSpec(
                        name="+forward",
                        allow_abbrev=False,
                        description="Forward a Gmail message to a new recipient",
                        arguments=(
                            DRY_RUN,
                            Argument(
                                "--message-id", metavar="ID", required=True
                            ),
                            Argument("--to", metavar="EMAILS", required=True),
                            Argument(
                                "--body",
                                metavar="TEXT",
                                help="Note above the forwarded message",
                            ),
                            *EXTRAS,
                        ),
                    ),
                    CommandSpec(
                        name="+triage",
                        allow_abbrev=False,
                        description="List message summaries (id, from, subject, "
                        "date, snippet) for a Gmail search query",
                        arguments=(
                            Argument(
                                "--query",
                                help='Gmail search query (default: "is:unread")',
                            ),
                            Argument(
                                "--max",
                                type="int",
                                metavar="N",
                                help="Max results (default: 20)",
                            ),
                        ),
                    ),
                ),
            ),
        ),
    ),
    handlers={
        **api_handlers(),
        "sheets +read": CLIHandler(fn=sheets_read),
        "sheets +append": CLIHandler(fn=sheets_append, write=True),
        "docs +write": CLIHandler(fn=docs_write, write=True),
        "gmail +send": CLIHandler(fn=send, write=True),
        "gmail +read": CLIHandler(fn=read),
        "gmail +reply": CLIHandler(fn=reply, write=True),
        "gmail +reply-all": CLIHandler(fn=reply_all, write=True),
        "gmail +forward": CLIHandler(fn=forward, write=True),
        "gmail +triage": CLIHandler(fn=triage),
    },
    config_model=GoogleConfig,
    client=google_api_client,
)
