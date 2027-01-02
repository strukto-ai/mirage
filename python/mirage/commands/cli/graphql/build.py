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

from mirage.commands.cli.graphql.call import call_operation
from mirage.commands.cli.graphql.constants import HELP_LIMIT, NAME
from mirage.commands.cli.graphql.options import option_schema
from mirage.commands.cli.source import flag_leaf, inputs_note
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.spec.types import CommandSpec
from mirage.core.graphql.client import GraphQLClient
from mirage.core.graphql.config import GraphQLConfig
from mirage.core.graphql.errors import GraphQLSpecError
from mirage.core.graphql.types import GraphQLSource


def build_cli(source: GraphQLSource) -> CLI:
    """Build one subcommand per named operation, without contacting the
    endpoint.

    Args:
        source (GraphQLSource): the operations of this tool.

    Raises:
        GraphQLSpecError: an input has no usable option name.
    """
    leaves = []
    handlers = {}
    for op in source.operations:
        try:
            spec, inputs = flag_leaf(
                op.name,
                op.description,
                option_schema(op.input_schema),
                HELP_LIMIT,
            )
        except ValueError as exc:
            raise GraphQLSpecError(f"operation {op.name!r}: {exc}") from None
        leaves.append(spec)
        handlers[op.name] = CLIHandler(
            fn=partial(call_operation, op, inputs),
            write=op.write,
            output_schema=op.output_schema,
        )
    return CLI(
        spec=CommandSpec(
            name=NAME,
            description="Run a named GraphQL operation",
            epilog=inputs_note(),
            subcommands=tuple(leaves),
        ),
        handlers=handlers,
        config_model=GraphQLConfig,
        client=GraphQLClient,
        source=source,
    )
