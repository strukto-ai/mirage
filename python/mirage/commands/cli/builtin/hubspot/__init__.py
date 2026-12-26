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

from mirage.commands.cli.builtin.hubspot.reads import (
    activities_list,
    associations_list,
    objects_count,
    objects_get,
    objects_list,
    objects_search,
    objects_types,
    owners_list,
    pipelines_get,
    pipelines_list,
    pipelines_stages,
    properties_get,
    properties_list,
    properties_options,
)
from mirage.commands.cli.builtin.hubspot.writes import (
    associations_create,
    objects_create,
    objects_update,
)
from mirage.commands.cli.constants import CLAP_VERSION_OPTION
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.spec.types import Argument, CommandSpec, UsageStyle
from mirage.core.hubspot.client import HubSpotClient
from mirage.core.hubspot.config import HubSpotConfig
from mirage.core.hubspot.constants import ACTIVITIES

FORMAT = Argument(
    "--format",
    choices=("jsonl", "json", "table"),
    help="How to print the result (default jsonl)",
)
WRITE_FORMAT = Argument(
    "--format",
    choices=("jsonl", "json"),
    help="How to print the result (default jsonl)",
)
TYPE = Argument(
    "--type",
    required=True,
    metavar="OBJECT_TYPE",
    help="Object type, such as contacts or deals",
)
PROPERTIES = Argument(
    "--properties", help="Properties to read, separated by commas"
)
PAGE = (
    Argument("--limit", type="int", help="Most rows to read, up to 100"),
    Argument("--after", help="Cursor of the page to read"),
)
FILTER = Argument(
    "--filter",
    action="append",
    help="Conditions joined by AND, such as amount>1000; repeat for OR",
)
PROPERTY = Argument(
    "--property", action="append", help="name=value to set, repeatable"
)
DRY_RUN = Argument(
    "--dry-run", action="store_true", help="Show the change without making it"
)

# The program tree follows HubSpot's Agent CLI as its public guide and its
# skills (Apache-2.0, https://github.com/hubspot/agent-cli-skills) describe
# it. The install carries the account, so `auth`, `whoami` and `upgrade`
# are out of scope.
HUBSPOT = CLI(
    spec=CommandSpec(
        name="hubspot",
        usage_style=UsageStyle.CLAP,
        arguments=(CLAP_VERSION_OPTION,),
        description="Read and change HubSpot CRM records",
        subcommands=(
            CommandSpec(
                name="objects",
                description="CRM records",
                subcommands=(
                    CommandSpec(
                        name="types",
                        description="List the object types",
                        arguments=(FORMAT,),
                    ),
                    CommandSpec(
                        name="list",
                        description="List records",
                        arguments=(TYPE, PROPERTIES, *PAGE, FORMAT),
                    ),
                    CommandSpec(
                        name="get",
                        description="Read records by ID",
                        arguments=(
                            Argument("id", nargs="*", metavar="IDS"),
                            TYPE,
                            PROPERTIES,
                            FORMAT,
                        ),
                    ),
                    CommandSpec(
                        name="search",
                        description="Find records by their properties",
                        arguments=(
                            TYPE,
                            FILTER,
                            PROPERTIES,
                            Argument("--sort", help="Property to sort by"),
                            Argument(
                                "--sort-dir",
                                choices=("asc", "desc"),
                                help="Sort direction (default desc)",
                            ),
                            *PAGE,
                            FORMAT,
                        ),
                    ),
                    CommandSpec(
                        name="count",
                        description="Count records",
                        arguments=(TYPE, FILTER, FORMAT),
                    ),
                    CommandSpec(
                        name="create",
                        description="Create records",
                        arguments=(TYPE, PROPERTY, DRY_RUN, WRITE_FORMAT),
                    ),
                    CommandSpec(
                        name="update",
                        description="Change records, after a --dry-run",
                        arguments=(
                            Argument("id", nargs="?", metavar="ID"),
                            TYPE,
                            PROPERTY,
                            DRY_RUN,
                            Argument(
                                "--digest", help="Digest the --dry-run printed"
                            ),
                            Argument(
                                "--confirm",
                                help="Record ID, or the number of records",
                            ),
                            WRITE_FORMAT,
                        ),
                    ),
                ),
            ),
            CommandSpec(
                name="properties",
                description="The properties of an object type",
                subcommands=(
                    CommandSpec(
                        name="list",
                        description="List properties",
                        arguments=(TYPE, FORMAT),
                    ),
                    CommandSpec(
                        name="get",
                        description="Read a property",
                        arguments=(
                            Argument("name", metavar="NAME"),
                            TYPE,
                            FORMAT,
                        ),
                    ),
                    CommandSpec(
                        name="options-list",
                        description="List the values a property allows",
                        arguments=(
                            Argument("name", metavar="NAME"),
                            TYPE,
                            FORMAT,
                        ),
                    ),
                ),
            ),
            CommandSpec(
                name="pipelines",
                description="Deal and ticket pipelines",
                subcommands=(
                    CommandSpec(
                        name="list",
                        description="List pipelines",
                        arguments=(TYPE, FORMAT),
                    ),
                    CommandSpec(
                        name="get",
                        description="Read a pipeline",
                        arguments=(
                            Argument("id", metavar="PIPELINE_ID"),
                            TYPE,
                            FORMAT,
                        ),
                    ),
                    CommandSpec(
                        name="stages",
                        description="List a pipeline's stages",
                        arguments=(
                            TYPE,
                            Argument(
                                "--pipeline", required=True, help="Pipeline ID"
                            ),
                            FORMAT,
                        ),
                    ),
                ),
            ),
            CommandSpec(
                name="associations",
                description="Links between records",
                subcommands=(
                    CommandSpec(
                        name="list",
                        description="List the records linked to one",
                        arguments=(
                            Argument(
                                "--from",
                                required=True,
                                help="Record, such as contacts:123",
                            ),
                            Argument(
                                "--to",
                                required=True,
                                help="Object type of the linked records",
                            ),
                            *PAGE,
                            FORMAT,
                        ),
                    ),
                    CommandSpec(
                        name="create",
                        description="Link records",
                        arguments=(
                            Argument(
                                "--from", help="Record, such as contacts:123"
                            ),
                            Argument("--to", help="Record, such as deals:456"),
                        ),
                    ),
                ),
            ),
            CommandSpec(
                name="owners",
                description="Users who can own records",
                subcommands=(
                    CommandSpec(
                        name="list",
                        description="List owners",
                        arguments=(
                            *PAGE,
                            FORMAT,
                        ),
                    ),
                ),
            ),
            CommandSpec(
                name="activities",
                description="Calls, emails, notes, meetings and tasks",
                subcommands=(
                    CommandSpec(
                        name="list",
                        description="List a record's activities, newest first",
                        arguments=(
                            Argument("--contact", help="Contact ID"),
                            Argument("--deal", help="Deal ID"),
                            Argument("--company", help="Company ID"),
                            Argument("--ticket", help="Ticket ID"),
                            Argument("--type", help="Object type of --record"),
                            Argument("--record", help="ID of any record"),
                            Argument(
                                "--activity-type",
                                choices=tuple(ACTIVITIES),
                                help="Only this kind of activity",
                            ),
                            Argument(
                                "--limit",
                                type="int",
                                help="Most activities (default 100)",
                            ),
                            FORMAT,
                        ),
                    ),
                ),
            ),
        ),
    ),
    handlers={
        "objects types": CLIHandler(fn=objects_types),
        "objects list": CLIHandler(fn=objects_list),
        "objects get": CLIHandler(fn=objects_get),
        "objects search": CLIHandler(fn=objects_search),
        "objects count": CLIHandler(fn=objects_count),
        "objects create": CLIHandler(fn=objects_create, write=True),
        "objects update": CLIHandler(fn=objects_update, write=True),
        "properties list": CLIHandler(fn=properties_list),
        "properties get": CLIHandler(fn=properties_get),
        "properties options-list": CLIHandler(fn=properties_options),
        "pipelines list": CLIHandler(fn=pipelines_list),
        "pipelines get": CLIHandler(fn=pipelines_get),
        "pipelines stages": CLIHandler(fn=pipelines_stages),
        "associations list": CLIHandler(fn=associations_list),
        "associations create": CLIHandler(fn=associations_create, write=True),
        "owners list": CLIHandler(fn=owners_list),
        "activities list": CLIHandler(fn=activities_list),
    },
    config_model=HubSpotConfig,
    client=HubSpotClient,
)
