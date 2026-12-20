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
    """One named query as a command.

    Args:
        name (str): the subcommand.
        operation_id (str): the query's exact name for operationName.
        description (str): the command's help text.
        input_schema (Mapping[str, JsonValue]): the query variables.
        flag_schema (Mapping[str, JsonValue]): the same variables with IDs read as text.
        output_schema (Mapping[str, JsonValue] | None): the known keys of
            the response data, if any.
    """

    name: str
    operation_id: str
    description: str
    input_schema: Mapping[str, JsonValue]
    flag_schema: Mapping[str, JsonValue]
    output_schema: Mapping[str, JsonValue] | None = None


@dataclass(frozen=True)
class GraphQLSource:
    """The fixed document and the queries it exposes.

    Args:
        document (str): the original text, including fragments.
        operations (tuple[GraphQLOperation, ...]): queries in document order.
        schema_sdl (str | None): public schema used to type the results.
    """

    document: str
    operations: tuple[GraphQLOperation, ...]
    schema_sdl: str | None = None
