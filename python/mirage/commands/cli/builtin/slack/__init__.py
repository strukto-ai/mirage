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

from mirage.accessor.slack import SlackAccessor
from mirage.commands.cli.builtin.slack.delete_message import delete_message
from mirage.commands.cli.builtin.slack.delete_scheduled_message import (
    delete_scheduled_message,
)
from mirage.commands.cli.builtin.slack.edit_message import edit_message
from mirage.commands.cli.builtin.slack.emoji_list import emoji_list
from mirage.commands.cli.builtin.slack.list_channels import list_channels
from mirage.commands.cli.builtin.slack.list_files import list_files
from mirage.commands.cli.builtin.slack.list_members import list_members
from mirage.commands.cli.builtin.slack.list_pins import list_pins
from mirage.commands.cli.builtin.slack.list_scheduled_messages import (
    list_scheduled_messages,
)
from mirage.commands.cli.builtin.slack.member_info import member_info
from mirage.commands.cli.builtin.slack.open_conversation import (
    open_conversation,
)
from mirage.commands.cli.builtin.slack.pin_message import pin_message
from mirage.commands.cli.builtin.slack.react import react
from mirage.commands.cli.builtin.slack.reactions import reactions
from mirage.commands.cli.builtin.slack.read_messages import read_messages
from mirage.commands.cli.builtin.slack.schedule_message import schedule_message
from mirage.commands.cli.builtin.slack.search import search
from mirage.commands.cli.builtin.slack.send_message import send_message
from mirage.commands.cli.builtin.slack.unpin_message import unpin_message
from mirage.commands.cli.builtin.slack.upload_file import upload_file
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.core.slack.config import SlackConfig

# The slack program, spelled with the OpenClaw Slack action vocabulary
# (kebab verbs: send-message, edit-message, delete-message, upload-file,
# read-messages, open-conversation, pin-message, list-pins, member-info,
# emoji-list). search, list-members, list-channels, list-files and the
# scheduled-message verbs are mirage extensions.
# Install with a SlackConfig; two installs are two workspaces.
SLACK = CLI(
    spec=CommandSpec(
        name="slack",
        description="Slack Web API client",
        subcommands=(
            CommandSpec(
                name="send-message",
                description="Post a message to a channel or thread",
                arguments=(
                    Argument("--channel", required=True),
                    Argument("--text", required=True),
                    Argument("--thread-ts", help="Reply in this thread"),
                    Argument(
                        "--reply-broadcast",
                        action="store_true",
                        help="Also show the thread reply in the channel",
                    ),
                ),
            ),
            CommandSpec(
                name="edit-message",
                description="Replace the text of a message",
                arguments=(
                    Argument("--channel", required=True),
                    Argument("--ts", required=True),
                    Argument("--text", required=True),
                ),
            ),
            CommandSpec(
                name="delete-message",
                description="Delete a message",
                arguments=(
                    Argument("--channel", required=True),
                    Argument("--ts", required=True),
                ),
            ),
            CommandSpec(
                name="upload-file",
                description="Share a workspace file in a channel or thread",
                arguments=(
                    Argument("--channel", required=True),
                    Argument(
                        "--file",
                        type="path",
                        required=True,
                        help="Workspace file to upload",
                    ),
                    Argument(
                        "--initial-comment",
                        help="Message posted with the file",
                    ),
                    Argument("--thread-ts", help="Share in this thread"),
                ),
            ),
            CommandSpec(
                name="read-messages",
                description="Read the most recent messages of a channel, DM "
                "or thread",
                arguments=(
                    Argument(
                        "--channel",
                        required=True,
                        help="Channel or DM ID, or a user ID for their DM",
                    ),
                    Argument("--thread-ts", help="Read this thread"),
                    Argument("--after", help="Only messages after this ts"),
                    Argument("--before", help="Only messages before this ts"),
                    Argument(
                        "--limit",
                        type="int",
                        help="Max messages (default: 20)",
                    ),
                ),
            ),
            CommandSpec(
                name="open-conversation",
                description="Open a DM or group DM",
                arguments=(
                    Argument(
                        "--users",
                        required=True,
                        help="User IDs, comma-separated",
                    ),
                ),
            ),
            CommandSpec(
                name="list-channels",
                description="List channels, optionally filtered",
                arguments=(
                    Argument("--query", help="Name filter"),
                    Argument(
                        "--types",
                        help="Slack conversation types (default: "
                        "public_channel,private_channel)",
                    ),
                ),
            ),
            CommandSpec(
                name="schedule-message",
                description="Post a message later",
                arguments=(
                    Argument("--channel", required=True),
                    Argument("--text", required=True),
                    Argument(
                        "--post-at",
                        type="int",
                        required=True,
                        help="When to post, in Unix seconds",
                    ),
                    Argument("--thread-ts", help="Reply in this thread"),
                ),
            ),
            CommandSpec(
                name="list-scheduled-messages",
                description="List messages waiting to be posted",
                arguments=(
                    Argument("--channel", help="Only in this channel"),
                ),
            ),
            CommandSpec(
                name="delete-scheduled-message",
                description="Cancel a message waiting to be posted",
                arguments=(
                    Argument("--channel", required=True),
                    Argument(
                        "--id", required=True, help="Scheduled message ID"
                    ),
                ),
            ),
            CommandSpec(
                name="react",
                description="Add an emoji reaction to a message",
                arguments=(
                    Argument("--channel", required=True),
                    Argument("--ts", required=True),
                    Argument(
                        "--emoji",
                        required=True,
                        help="Emoji name without colons",
                    ),
                ),
            ),
            CommandSpec(
                name="reactions",
                description="List the reactions on a message",
                arguments=(
                    Argument("--channel", required=True),
                    Argument("--ts", required=True),
                ),
            ),
            CommandSpec(
                name="pin-message",
                description="Pin a message to its channel",
                arguments=(
                    Argument("--channel", required=True),
                    Argument("--ts", required=True),
                ),
            ),
            CommandSpec(
                name="unpin-message",
                description="Remove a pin from a message",
                arguments=(
                    Argument("--channel", required=True),
                    Argument("--ts", required=True),
                ),
            ),
            CommandSpec(
                name="list-pins",
                description="List the pinned items of a channel",
                arguments=(Argument("--channel", required=True),),
            ),
            CommandSpec(
                name="member-info",
                description="Fetch one user's profile",
                arguments=(
                    Argument("--user", help="User ID (default: your own)"),
                ),
            ),
            CommandSpec(
                name="list-members",
                description="List workspace members, optionally filtered",
                arguments=(
                    Argument("--query", help="Name or email filter"),
                    Argument("--channel", help="Only this channel's members"),
                ),
            ),
            CommandSpec(
                name="list-files",
                description="List shared files, newest first",
                arguments=(
                    Argument("--channel", help="Only files shared here"),
                    Argument("--user", help="Only files this user shared"),
                    Argument(
                        "--count",
                        type="int",
                        help="Results per page (default 100)",
                    ),
                    Argument(
                        "--page",
                        type="int",
                        help="1-based page number (default 1)",
                    ),
                ),
            ),
            CommandSpec(
                name="emoji-list",
                description="List the workspace's custom emoji",
            ),
            CommandSpec(
                name="search",
                description="Search messages with Slack query operators",
                arguments=(
                    Argument(
                        "--query",
                        required=True,
                        help="Slack search query (supports operators "
                        "like 'from:@user', 'in:#channel')",
                    ),
                    Argument(
                        "--count",
                        type="int",
                        help="Results per page (1-100, default 20)",
                    ),
                    Argument(
                        "--page",
                        type="int",
                        help="1-based page number (default 1)",
                    ),
                ),
            ),
        ),
    ),
    handlers={
        "send-message": CLIHandler(fn=send_message, write=True),
        "edit-message": CLIHandler(fn=edit_message, write=True),
        "delete-message": CLIHandler(fn=delete_message, write=True),
        "upload-file": CLIHandler(fn=upload_file, write=True),
        "read-messages": CLIHandler(fn=read_messages),
        "open-conversation": CLIHandler(fn=open_conversation, write=True),
        "list-channels": CLIHandler(fn=list_channels),
        "schedule-message": CLIHandler(fn=schedule_message, write=True),
        "list-scheduled-messages": CLIHandler(fn=list_scheduled_messages),
        "delete-scheduled-message": CLIHandler(
            fn=delete_scheduled_message, write=True
        ),
        "react": CLIHandler(fn=react, write=True),
        "reactions": CLIHandler(fn=reactions),
        "pin-message": CLIHandler(fn=pin_message, write=True),
        "unpin-message": CLIHandler(fn=unpin_message, write=True),
        "list-pins": CLIHandler(fn=list_pins),
        "member-info": CLIHandler(fn=member_info),
        "list-members": CLIHandler(fn=list_members),
        "list-files": CLIHandler(fn=list_files),
        "emoji-list": CLIHandler(fn=emoji_list),
        "search": CLIHandler(fn=search),
    },
    config_model=SlackConfig,
    accessor=SlackAccessor,
)
