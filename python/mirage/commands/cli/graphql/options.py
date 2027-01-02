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

from mirage.types import JsonValue
from mirage.utils.records import as_object


def _as_option(prop: JsonValue) -> JsonValue:
    """A property as an option takes it: an ID as its text, so ``007`` stays
    as typed."""
    if not isinstance(prop, dict):
        return prop
    kinds = prop.get("type")
    if isinstance(kinds, list) and "string" in kinds:
        return {**prop, "type": [kind for kind in kinds if kind != "integer"]}
    return (
        {**prop, "items": _as_option(prop["items"])}
        if "items" in prop
        else prop
    )


def option_schema(schema: Mapping[str, JsonValue]) -> dict[str, JsonValue]:
    """An operation's inputs as its command's options take them.

    Args:
        schema (Mapping[str, JsonValue]): the operation's ``input_schema``.
    """
    properties = as_object(schema.get("properties"))
    return {
        **schema,
        "properties": {
            key: _as_option(prop) for key, prop in properties.items()
        },
    }
