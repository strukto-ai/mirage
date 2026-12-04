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

import re

from mirage.types import JsonValue

OPERATORS = {
    "@!=": "NOT_IN",
    "@=": "IN",
    "!=": "NEQ",
    ">=": "GTE",
    "<=": "LTE",
    "=": "EQ",
    ">": "GT",
    "<": "LT",
    "~": "CONTAINS_TOKEN",
}

CONDITION = re.compile(r"(\w+)\s*(@!=|@=|!=|>=|<=|=|>|<|~)\s*(.*)", re.DOTALL)
PRESENCE = re.compile(r"(!?)(\w+)(\??)")


def _condition(text: str) -> dict[str, JsonValue]:
    compared = CONDITION.fullmatch(text)
    if compared is not None:
        name, sign, value = compared.groups()
        found: dict[str, JsonValue] = {
            "propertyName": name,
            "operator": OPERATORS[sign],
        }
        if sign.startswith("@"):
            found["values"] = [part.strip() for part in value.split(",")]
        else:
            found["value"] = value
        return found
    present = PRESENCE.fullmatch(text)
    if present is None or (present[1] and present[3]):
        raise ValueError(f"invalid filter condition: {text!r}")
    operator = "NOT_HAS_PROPERTY" if present[1] else "HAS_PROPERTY"
    return {"propertyName": present[2], "operator": operator}


def filter_group(text: str) -> dict[str, JsonValue]:
    """One ``--filter`` as HubSpot's search takes it.

    Args:
        text (str): conditions joined by ``AND``, such as
            ``dealstage=closedwon AND amount>=1000``.

    Raises:
        ValueError: a condition is neither a comparison nor a name.
    """
    parts = re.split(r"\s+AND\s+", text.strip())
    return {"filters": [_condition(part.strip()) for part in parts]}
