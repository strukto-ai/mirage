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

from mirage.commands.cli.operand import flag_object
from mirage.commands.cli.types import FlagInput
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.types import Context
from mirage.core.graphql.client import GraphQLClient
from mirage.core.graphql.errors import GraphQLRequestError
from mirage.core.graphql.types import GraphQLOperation
from mirage.core.render.json import compact_json_text
from mirage.io.types import IOResult
from mirage.shell.bytes import encode_text
from mirage.types import PathSpec


async def call_operation(
    operation: GraphQLOperation,
    inputs: tuple[FlagInput, ...],
    client: GraphQLClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[bytes | None, IOResult]:
    """Call one operation with the object its options describe. Its data is
    printed even where the service says something went wrong beside it, which
    fails the command.

    Args:
        operation (GraphQLOperation): the selected operation.
        inputs (tuple[FlagInput, ...]): its options.
        client (GraphQLClient): the installed account.
        paths (list[PathSpec]): unused.
        texts (list[str]): unexpected operands.
        ctx (Context): flags and the selected subcommand.
    """
    try:
        arguments = flag_object(inputs, FlagView(ctx.flags, ctx.spec), texts)
    except ValueError as error:
        return None, IOResult(
            exit_code=2, stderr=encode_text(f"{operation.name}: {error}\n")
        )
    try:
        answer = await client.execute(operation, arguments)
    except GraphQLRequestError as error:
        return None, IOResult(
            exit_code=1, stderr=encode_text(f"{operation.name}: {error}\n")
        )
    printed = (compact_json_text(answer.data) + "\n").encode()
    if answer.errors is None:
        return printed, IOResult()
    stderr = encode_text(f"{operation.name}: {answer.errors}\n")
    return printed, IOResult(exit_code=1, stderr=stderr)
