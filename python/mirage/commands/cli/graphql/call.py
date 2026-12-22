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

from mirage.accessor.graphql import GraphQLAccessor
from mirage.commands.cli.operand import flag_object
from mirage.commands.cli.types import FlagInput
from mirage.commands.config import Context
from mirage.commands.spec.flag_view import FlagView
from mirage.core.graphql.errors import GraphQLRequestError
from mirage.core.graphql.types import GraphQLOperation
from mirage.core.render.json import stringify
from mirage.io.types import IOResult
from mirage.types import PathSpec


async def call_operation(
    document: str,
    operation: GraphQLOperation,
    inputs: tuple[FlagInput, ...],
    accessor: GraphQLAccessor,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[bytes | None, IOResult]:
    """Send an installed query with only its variables supplied by the caller.

    Args:
        document (str): the host's fixed query document.
        operation (GraphQLOperation): the selected query.
        inputs (tuple[FlagInput, ...]): variable options.
        accessor (GraphQLAccessor): the installed account.
        paths (list[PathSpec]): unused.
        texts (list[str]): unexpected operands.
        ctx (Context): flags and the selected subcommand.
    """
    try:
        variables = flag_object(inputs, FlagView(ctx.flags, ctx.spec), texts)
    except ValueError as error:
        return None, IOResult(
            exit_code=2, stderr=f"{operation.name}: {error}\n".encode()
        )
    try:
        data = await accessor.execute(
            document, operation.operation_id, variables
        )
        text = stringify(data)
    except RecursionError:
        # A reply can parse at a depth the writer cannot walk.
        return None, IOResult(
            exit_code=1,
            stderr=f"{operation.name}: invalid GraphQL response\n".encode(),
        )
    except GraphQLRequestError as error:
        return None, IOResult(
            exit_code=1, stderr=f"{operation.name}: {error}\n".encode()
        )
    return (text + "\n").encode(), IOResult()
