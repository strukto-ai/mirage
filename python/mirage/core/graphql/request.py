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

from mirage.core.graphql.constants import RESERVED_SELECT, SELECT
from mirage.core.graphql.types import GraphQLOperation
from mirage.types import JsonValue
from mirage.utils.records import as_object


def request_of(
    operation: GraphQLOperation, arguments: Mapping[str, JsonValue]
) -> tuple[str, dict[str, JsonValue]]:
    """What one call sends: the operation, asking for the fields its
    ``select`` input names when it has one, and its variables.

    Args:
        operation (GraphQLOperation): the operation called.
        arguments (Mapping[str, JsonValue]): the validated inputs.

    Raises:
        ValueError: ``select`` is not a list of fields.
    """
    if operation.selection is None:
        return operation.document, dict(arguments)
    properties = as_object(operation.input_schema.get("properties"))
    key = RESERVED_SELECT if RESERVED_SELECT in properties else SELECT
    given = arguments.get(key)
    fields = operation.selection
    if isinstance(given, str):
        from graphql.error import (  # noqa: PLC0415 - cold start
            GraphQLError,
        )

        from mirage.core.graphql.selection import (  # noqa: PLC0415 - cold start
            selection_text,
        )

        try:
            fields = selection_text(given)
        except GraphQLError as error:
            raise ValueError(f"{key}: {error.message}") from error
        except (ValueError, RecursionError) as error:
            raise ValueError(f"{key}: {error}") from error
    variables = {
        name: value for name, value in arguments.items() if name != key
    }
    return f"{operation.document} {fields} }}", variables
