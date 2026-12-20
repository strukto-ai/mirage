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

from mirage.accessor.graphql import GraphQLAccessor
from mirage.commands.cli.graphql.call import call_operation
from mirage.commands.cli.graphql.constants import HELP_LIMIT, NAME
from mirage.commands.cli.source import flag_leaf, inputs_note
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.spec.types import CommandSpec
from mirage.core.graphql.config import GraphQLConfig
from mirage.core.graphql.errors import GraphQLSpecError
from mirage.core.graphql.spec import build_source


def graphql_cli(document: str) -> CLI:
    """Build one subcommand per named query, without contacting the endpoint.

    Args:
        document (str): trusted GraphQL queries and fragments. Install with
            a fixed base_url and account credentials in the CLI config.
    """
    source = build_source(document)
    leaves = []
    handlers = {}
    for op in source.operations:
        try:
            spec, inputs = flag_leaf(
                op.name, op.description, op.input_schema, HELP_LIMIT
            )
        except ValueError as exc:
            raise GraphQLSpecError(f"operation {op.name!r}: {exc}") from None
        leaves.append(spec)
        handlers[op.name] = CLIHandler(
            fn=partial(call_operation, document, op, inputs),
            write=False,
            output_schema=op.output_schema,
        )
    return CLI(
        spec=CommandSpec(
            name=NAME,
            description="Run a named GraphQL query",
            epilog=inputs_note(),
            subcommands=tuple(leaves),
        ),
        handlers=handlers,
        config_model=GraphQLConfig,
        accessor=GraphQLAccessor,
        graphql=source,
    )
