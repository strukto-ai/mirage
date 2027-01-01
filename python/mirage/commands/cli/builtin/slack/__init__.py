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

from mirage.commands.cli.builtin.slack.api import api
from mirage.commands.cli.constants import VERSION_OPTION
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.spec.types import Argument, CommandSpec, UsageStyle
from mirage.core.slack.client import SlackClient
from mirage.core.slack.config import SlackConfig

# Bind the method before parsing its fields so command policy sees every
# write, including when the request body comes from --json.
METHODS = {
    "api.test": ("Test the Slack API connection", False, "hello=world"),
    "auth.test": ("Check the installed account", False, ""),
    "chat.delete": (
        "Delete a message",
        True,
        "channel=C0123 ts=1712345678.123456",
    ),
    "chat.deleteScheduledMessage": (
        "Cancel a scheduled message",
        True,
        "channel=C0123 scheduled_message_id=Q0123",
    ),
    "chat.getPermalink": (
        "Get a link to a message",
        False,
        "channel=C0123 message_ts=1712345678.123456",
    ),
    "chat.postMessage": (
        "Post a message to a channel or thread",
        True,
        'channel=C0123 text="Hello team"',
    ),
    "chat.scheduleMessage": (
        "Schedule a message",
        True,
        'channel=C0123 text="Reminder" post_at=$(( $(date +%s) + 3600 ))',
    ),
    "chat.scheduledMessages.list": (
        "List scheduled messages",
        False,
        "channel=C0123 limit=10",
    ),
    "chat.update": (
        "Edit a message",
        True,
        'channel=C0123 ts=1712345678.123456 text="Updated message"',
    ),
    "conversations.history": (
        "Read messages in a conversation",
        False,
        "channel=C0123 limit=10",
    ),
    "conversations.info": ("Get a conversation", False, "channel=C0123"),
    "conversations.list": (
        "List conversations",
        False,
        "types=public_channel,private_channel limit=50",
    ),
    "conversations.members": (
        "List the members of a conversation",
        False,
        "channel=C0123 limit=50",
    ),
    "conversations.open": ("Open a direct message", True, "users=U0123"),
    "conversations.replies": (
        "Read a thread",
        False,
        "channel=C0123 ts=1712345678.123456",
    ),
    "emoji.list": ("List custom emoji", False, ""),
    "files.completeUploadExternal": (
        "Complete a file upload",
        True,
        'channel_id=C0123 files=\'[{"id":"F0123"}]\'',
    ),
    "files.getUploadURLExternal": (
        "Request a file upload URL",
        True,
        "filename=report.csv length=1024",
    ),
    "files.list": ("List shared files", False, "channel=C0123 count=20"),
    "pins.add": (
        "Pin an item",
        True,
        "channel=C0123 timestamp=1712345678.123456",
    ),
    "pins.list": ("List pinned items", False, "channel=C0123"),
    "pins.remove": (
        "Unpin an item",
        True,
        "channel=C0123 timestamp=1712345678.123456",
    ),
    "reactions.add": (
        "Add a reaction",
        True,
        "channel=C0123 timestamp=1712345678.123456 name=thumbsup",
    ),
    "reactions.get": (
        "Get reactions for an item",
        False,
        "channel=C0123 timestamp=1712345678.123456",
    ),
    "reactions.remove": (
        "Remove a reaction",
        True,
        "channel=C0123 timestamp=1712345678.123456 name=thumbsup",
    ),
    "search.all": (
        "Search messages and files",
        False,
        'query="release plan" count=10',
    ),
    "search.files": (
        "Search files",
        False,
        'query="quarterly report" count=10',
    ),
    "search.messages": (
        "Search messages",
        False,
        'query="in:general release" count=10',
    ),
    "users.info": ("Get a user", False, "user=U0123"),
    "users.list": ("List users", False, "limit=20"),
    "users.lookupByEmail": (
        "Find a user by email",
        False,
        "email=ana@example.com",
    ),
}

GLOBAL_OPTIONS = (
    Argument("--no-color", action="store_true", help="Use plain text output"),
    Argument(
        "-s",
        "--skip-update",
        action="store_true",
        help="Skip checking for updates",
    ),
)
API_OPTIONS = (
    Argument("-X", "--method", help="HTTP method (POST or GET, default POST)"),
    Argument("--json", help="JSON request body"),
    Argument("--data", help="Form-encoded request body"),
    *GLOBAL_OPTIONS,
)

SLACK = CLI(
    spec=CommandSpec(
        name="slack",
        description="Slack CLI",
        usage_style=UsageStyle.COBRA,
        allow_abbrev=False,
        arguments=(*GLOBAL_OPTIONS, VERSION_OPTION),
        epilog="Run slack help api to list methods and examples.",
        subcommands=(
            CommandSpec(
                name="api",
                description="Call a Slack Web API method",
                allow_abbrev=False,
                arguments=API_OPTIONS,
                epilog=(
                    "Examples\n"
                    "  slack api conversations.list limit=10\n"
                    "  slack api -X GET conversations.history channel=C0123 limit=5\n"
                    "  slack api chat.postMessage --json "
                    """'{"channel":"C0123","text":"Hello"}'"""
                ),
                subcommands=tuple(
                    CommandSpec(
                        name=name,
                        description=description,
                        allow_abbrev=False,
                        epilog=f"Example\n  slack api {name} {example}".rstrip(),
                        arguments=(
                            *API_OPTIONS,
                            Argument(
                                "parameters",
                                nargs="*",
                                metavar="key=value",
                                help="Form fields or a single JSON object",
                            ),
                        ),
                    )
                    for name, (description, _, example) in METHODS.items()
                ),
            ),
        ),
    ),
    handlers={
        f"api {method}": CLIHandler(fn=partial(api, method), write=write)
        for method, (_, write, _) in METHODS.items()
    },
    config_model=SlackConfig,
    client=SlackClient,
)
