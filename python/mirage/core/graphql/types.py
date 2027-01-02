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

from collections.abc import Mapping
from dataclasses import dataclass

from mirage.types import JsonValue


@dataclass(frozen=True)
class GraphQLOperation:
    """One operation as a command.

    Args:
        name (str): the subcommand.
        operation_id (str): its exact name, for ``operationName``.
        description (str): the command's help text.
        document (str): all a call sends: the operation and the fragments it
            uses. A generated operation's ends where the fields it asks for
            begin.
        selection (str | None): the fields a call to a generated operation
            gets unless its ``select`` input names others; None for an
            operation the host wrote.
        write (bool): whether it is a mutation.
        input_schema (Mapping[str, JsonValue]): its variables.
        output_schema (Mapping[str, JsonValue] | None): what its answer's
            data holds, for whoever reads the tool's types.
    """

    name: str
    operation_id: str
    description: str
    document: str
    selection: str | None
    write: bool
    input_schema: Mapping[str, JsonValue]
    output_schema: Mapping[str, JsonValue] | None = None


@dataclass(frozen=True)
class GraphQLSource:
    """What a CLI is built from.

    Args:
        document (str): the document its operations come from, or the
            endpoint they were generated from.
        operations (tuple[GraphQLOperation, ...]): those operations, in order.
    """

    document: str
    operations: tuple[GraphQLOperation, ...]


@dataclass(frozen=True)
class GraphQLAnswer:
    """What one call answered.

    Args:
        data (dict[str, JsonValue]): its data.
        errors (str | None): what the service said went wrong beside it.
    """

    data: dict[str, JsonValue]
    errors: str | None
