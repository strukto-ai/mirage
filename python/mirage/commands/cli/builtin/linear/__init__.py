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

from dataclasses import replace

from mirage.commands.cli.builtin.linear import reads
from mirage.commands.cli.builtin.linear.comment.add import add as comment_add
from mirage.commands.cli.builtin.linear.comment.update import (
    update as comment_update,
)
from mirage.commands.cli.builtin.linear.issue import relation
from mirage.commands.cli.builtin.linear.issue.create import create
from mirage.commands.cli.builtin.linear.issue.update import update
from mirage.commands.cli.constants import CLAP_VERSION_OPTION
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.spec.types import (
    Argument,
    CommandSpec,
    NegativeNumberArgument,
    UsageStyle,
)
from mirage.core.linear.client import LinearClient
from mirage.core.linear.config import LinearConfig

TEAM_OPTION = Argument("--team", required=True, help="Team key, name, or ID")
TEAM = Argument("team", metavar="TEAM", help="Team key, name, or ID")
ISSUE = Argument(
    "issue",
    metavar="ISSUE",
    help="Issue key like ENG-123, or a Linear issue URL",
)
RELATION_ARGUMENTS = (
    Argument("issue", metavar="ISSUE", help="Issue ID like ENG-123, or a URL"),
    Argument(
        "relation",
        metavar="RELATION",
        help=(
            "How ISSUE relates to RELATED "
            "[possible values: blocks, blocked-by, related, duplicate]"
        ),
    ),
    Argument("related", metavar="RELATED", help="The other issue"),
)
JSON = Argument("-j", "--json", action="store_true", help="Print JSON")
NO_PAGER = Argument(
    "--no-pager", action="store_true", help="Do not page long output"
)
YES = Argument(
    "-y", "--yes", action="store_true", help="Do not ask for confirmation"
)
BODY_FILE = Argument(
    "--body-file",
    metavar="FILE",
    type="path",
    help="Read Markdown from a file (- for stdin)",
)
BODY = Argument(
    "-b",
    "--body",
    metavar="TEXT",
    help="Comment text in Markdown (or pipe via stdin)",
)
FIELDS = (
    Argument(
        "--description-file",
        metavar="FILE",
        type="path",
        help="Read Markdown from a file (- for stdin)",
    ),
    Argument(
        "-d", "--description", help="Markdown description (or pipe via stdin)"
    ),
    Argument(
        "-a",
        "--assignee",
        metavar="USER",
        help="Assignee name, email, ID or @me",
    ),
    Argument("-s", "--state", help="Workflow state name or type"),
    Argument(
        "-p",
        "--priority",
        help="Priority by name or number: 0 none, 1 urgent, 2 high, 3 medium, 4 low",
    ),
    Argument(
        "-l",
        "--label",
        action="append",
        help="Set labels, replacing the current ones; repeatable",
    ),
    Argument("--due-date", metavar="DATE", help="Due date (YYYY-MM-DD)"),
    Argument("--parent", metavar="ISSUE", help="Parent issue key"),
    Argument("--project", help="Project ID or name"),
)

NO_INPUT = Argument(
    "--no-input",
    action="store_true",
    help="Never prompt; fail instead when a required value is missing",
)


def _with_no_input(node: CommandSpec) -> CommandSpec:
    return replace(
        node,
        arguments=(*node.arguments, NO_INPUT),
        subcommands=tuple(_with_no_input(child) for child in node.subcommands),
    )


def _spec() -> CommandSpec:
    return CommandSpec(
        name="linear",
        arguments=(CLAP_VERSION_OPTION,),
        description="Work with Linear from the command line",
        usage_style=UsageStyle.CLAP,
        subcommands=(
            CommandSpec(
                name="issue",
                description="Manage issues",
                subcommands=(
                    CommandSpec(
                        name="list",
                        aliases=("mine",),
                        description="List issues, assigned to you by default",
                        arguments=(
                            Argument(
                                "-s",
                                "--state",
                                action="append",
                                metavar="STATE",
                                help=(
                                    "Workflow state type, name "
                                    "or ID (repeatable, default unstarted)"
                                ),
                            ),
                            Argument(
                                "--all-states",
                                action="store_true",
                                help="Include every workflow state",
                            ),
                            Argument(
                                "--sort",
                                metavar="SORT",
                                help="Order by priority (default) or manual position",
                            ),
                            TEAM_OPTION,
                            Argument(
                                "--assignee",
                                metavar="USER",
                                help="Filter by username, email, name or @me",
                            ),
                            Argument(
                                "-A",
                                "--all-assignees",
                                action="store_true",
                                help="Include every assignee",
                            ),
                            Argument(
                                "-U",
                                "--unassigned",
                                action="store_true",
                                help="Only issues without an assignee",
                            ),
                            Argument(
                                "--project",
                                metavar="PROJECT",
                                help="Filter by project name or ID",
                            ),
                            NegativeNumberArgument(
                                "--cycle",
                                metavar="CYCLE",
                                help=(
                                    "Filter by cycle name, number, "
                                    "active, next, previous or offset"
                                ),
                            ),
                            Argument(
                                "-l",
                                "--label",
                                action="append",
                                metavar="LABEL",
                                help="Require this label (repeat to require several)",
                            ),
                            Argument(
                                "--created-after",
                                metavar="DATE",
                                help=(
                                    "Created on or after a date "
                                    "(YYYY-MM-DD or RFC 3339)"
                                ),
                            ),
                            Argument(
                                "--updated-after",
                                metavar="DATE",
                                help=(
                                    "Updated on or after a date "
                                    "(YYYY-MM-DD or RFC 3339)"
                                ),
                            ),
                            Argument(
                                "--limit",
                                metavar="LIMIT",
                                help="Maximum issues to show (default 50, or all)",
                            ),
                            NO_PAGER,
                            JSON,
                        ),
                    ),
                    CommandSpec(
                        name="query",
                        description="Search issues by text",
                        arguments=(
                            Argument(
                                "--search",
                                required=True,
                                help="Search issue titles and descriptions",
                            ),
                            Argument(
                                "--search-comments",
                                action="store_true",
                                help="Also search comments",
                            ),
                            Argument(
                                "--all-teams",
                                action="store_true",
                                help="Search across teams",
                            ),
                            Argument(
                                "--team", help="Restrict results to a team"
                            ),
                            JSON,
                            NO_PAGER,
                        ),
                    ),
                    CommandSpec(
                        name="view",
                        description="Show an issue",
                        arguments=(
                            Argument(
                                "issue",
                                metavar="ISSUE",
                                nargs="?",
                                help="Issue key like ENG-123, or a Linear issue URL",
                            ),
                            Argument(
                                "--no-comments",
                                action="store_true",
                                help="Leave out comments",
                            ),
                            Argument(
                                "--show-resolved-threads",
                                action="store_true",
                                help="Include resolved comment threads",
                            ),
                            NO_PAGER,
                            JSON,
                            Argument(
                                "--no-download",
                                action="store_true",
                                help="Keep remote image and file URLs",
                            ),
                        ),
                    ),
                    CommandSpec(
                        name="create",
                        description="Create an issue",
                        arguments=(
                            Argument(
                                "-t",
                                "--title",
                                required=True,
                                help="Issue title",
                            ),
                            TEAM_OPTION,
                            *FIELDS,
                            YES,
                        ),
                    ),
                    CommandSpec(
                        name="update",
                        description="Update an issue",
                        arguments=(
                            ISSUE,
                            Argument("-t", "--title", help="New title"),
                            *FIELDS,
                            Argument(
                                "--unassign",
                                action="store_true",
                                help="Remove the assignee",
                            ),
                            Argument(
                                "--add-label",
                                metavar="LABEL",
                                action="append",
                                help="Add a label, keeping the others; repeatable",
                            ),
                            Argument(
                                "--remove-label",
                                metavar="LABEL",
                                action="append",
                                help="Remove a label, keeping the others; repeatable",
                            ),
                            Argument(
                                "--clear-due-date",
                                action="store_true",
                                help="Remove the due date",
                            ),
                            Argument(
                                "--clear-parent",
                                action="store_true",
                                help="Remove the parent",
                            ),
                            Argument(
                                "--clear-project",
                                action="store_true",
                                help="Remove the issue from its project",
                            ),
                        ),
                    ),
                    CommandSpec(
                        name="comment",
                        description="Manage comments on an issue",
                        subcommands=(
                            CommandSpec(
                                name="list",
                                description="List an issue's comments",
                                arguments=(ISSUE, JSON, NO_PAGER),
                            ),
                            CommandSpec(
                                name="add",
                                description="Comment on an issue",
                                arguments=(ISSUE, BODY, BODY_FILE, YES),
                            ),
                            CommandSpec(
                                name="update",
                                description="Edit a comment",
                                arguments=(
                                    Argument(
                                        "comment",
                                        metavar="COMMENT",
                                        help="Comment ID",
                                    ),
                                    BODY,
                                    BODY_FILE,
                                    YES,
                                ),
                            ),
                        ),
                    ),
                    CommandSpec(
                        name="relation",
                        description="Manage issue relations",
                        subcommands=(
                            CommandSpec(
                                name="add",
                                description="Relate two issues",
                                arguments=RELATION_ARGUMENTS,
                            ),
                            CommandSpec(
                                name="list",
                                description="List an issue's relations",
                                arguments=(
                                    Argument(
                                        "issue",
                                        metavar="ISSUE",
                                        nargs="?",
                                        help="Issue ID like ENG-123, or a URL",
                                    ),
                                ),
                            ),
                            CommandSpec(
                                name="delete",
                                description="Remove a relation between two issues",
                                arguments=(
                                    *RELATION_ARGUMENTS,
                                    Argument(
                                        "-y",
                                        "--yes",
                                        "-f",
                                        "--force",
                                        "--confirm",
                                        action="store_true",
                                        help="Do not ask for confirmation",
                                    ),
                                ),
                            ),
                        ),
                    ),
                ),
            ),
            CommandSpec(
                name="project",
                description="Manage projects",
                subcommands=(
                    CommandSpec(
                        name="list",
                        description="List a team's projects",
                        arguments=(TEAM_OPTION, JSON),
                    ),
                    CommandSpec(
                        name="view",
                        description="Show a project",
                        arguments=(
                            Argument(
                                "project",
                                metavar="PROJECT",
                                help="Project ID or name",
                            ),
                            JSON,
                            NO_PAGER,
                        ),
                    ),
                ),
            ),
            CommandSpec(
                name="cycle",
                description="View team cycles",
                subcommands=(
                    CommandSpec(
                        name="list",
                        description="List a team's cycles",
                        arguments=(TEAM_OPTION, JSON),
                    ),
                    CommandSpec(
                        name="view",
                        description="Show a cycle",
                        arguments=(
                            Argument(
                                "cycle",
                                metavar="CYCLE",
                                help="Cycle name, number or active",
                            ),
                            TEAM_OPTION,
                            JSON,
                            NO_PAGER,
                        ),
                    ),
                ),
            ),
            CommandSpec(
                name="document",
                description="Manage documents",
                subcommands=(
                    CommandSpec(
                        name="list",
                        description="List a team's documents",
                        arguments=(TEAM_OPTION, JSON),
                    ),
                    CommandSpec(
                        name="view",
                        description="Show a document",
                        arguments=(
                            Argument(
                                "document",
                                metavar="DOCUMENT",
                                help="Document ID",
                            ),
                            JSON,
                            NO_PAGER,
                        ),
                    ),
                ),
            ),
            CommandSpec(
                name="label",
                description="Manage issue labels",
                subcommands=(
                    CommandSpec(
                        name="list",
                        description="List a team's labels",
                        arguments=(TEAM_OPTION, JSON),
                    ),
                ),
            ),
            CommandSpec(
                name="team",
                description="Manage teams",
                subcommands=(
                    CommandSpec(
                        name="list",
                        description="List teams",
                        arguments=(JSON,),
                    ),
                    CommandSpec(
                        name="members",
                        description="List a team's members",
                        arguments=(TEAM, JSON),
                    ),
                    CommandSpec(
                        name="states",
                        description="List a team's workflow states",
                        arguments=(TEAM, JSON),
                    ),
                ),
            ),
            CommandSpec(
                name="user",
                description="List workspace members",
                subcommands=(
                    CommandSpec(
                        name="list",
                        description="List workspace users",
                        arguments=(JSON,),
                    ),
                ),
            ),
        ),
    )


LINEAR = CLI(
    spec=_with_no_input(_spec()),
    handlers={
        "issue list": CLIHandler(fn=reads.issue_list),
        "issue query": CLIHandler(fn=reads.issue_query),
        "issue view": CLIHandler(fn=reads.issue_view),
        "issue create": CLIHandler(fn=create, write=True),
        "issue update": CLIHandler(fn=update, write=True),
        "issue comment list": CLIHandler(fn=reads.comment_list),
        "issue comment add": CLIHandler(fn=comment_add, write=True),
        "issue comment update": CLIHandler(fn=comment_update, write=True),
        "issue relation add": CLIHandler(fn=relation.add, write=True),
        "issue relation list": CLIHandler(fn=relation.list_relations),
        "issue relation delete": CLIHandler(
            fn=relation.delete_relation, write=True
        ),
        "project list": CLIHandler(fn=reads.project_list),
        "project view": CLIHandler(fn=reads.project_view),
        "cycle list": CLIHandler(fn=reads.cycle_list),
        "cycle view": CLIHandler(fn=reads.cycle_view),
        "document list": CLIHandler(fn=reads.document_list),
        "document view": CLIHandler(fn=reads.document_view),
        "label list": CLIHandler(fn=reads.label_list),
        "team list": CLIHandler(fn=reads.team_list),
        "team members": CLIHandler(fn=reads.team_members),
        "team states": CLIHandler(fn=reads.team_states),
        "user list": CLIHandler(fn=reads.user_list),
    },
    config_model=LinearConfig,
    client=LinearClient,
)
