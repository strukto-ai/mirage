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

from mirage.core.openapi.constants import FORM_MEDIA
from mirage.core.render.json import compact_json_text
from mirage.types import JsonValue


def is_form(media: str | None) -> bool:
    """Whether a body of this media type is sent as a form.

    Args:
        media (str | None): the media type, parameters allowed.
    """
    return (
        media is not None and media.split(";")[0].strip().lower() == FORM_MEDIA
    )


def scalar(value: JsonValue) -> str:
    """One value as a query, header or form string: a string as it is,
    anything else as compact JSON (``true``, ``3``).

    Args:
        value (JsonValue): the value.
    """
    return value if isinstance(value, str) else compact_json_text(value)


def form_pairs(
    value: Mapping[str, JsonValue], prefix: str = ""
) -> list[tuple[str, str]]:
    """A form body's pairs, nested objects and lists in brackets
    (``metadata[plan]``, ``items[0][price]``); a null is left out.

    Args:
        value (Mapping[str, JsonValue]): the body object.
        prefix (str): the bracketed key of an enclosing object.
    """
    pairs: list[tuple[str, str]] = []
    for name, item in value.items():
        key = f"{prefix}[{name}]" if prefix else name
        pairs.extend(_entries_of(key, item))
    return pairs


def _entries_of(key: str, value: JsonValue) -> list[tuple[str, str]]:
    if value is None:
        return []
    if isinstance(value, dict):
        return form_pairs(value, key)
    if isinstance(value, list):
        return [
            pair
            for index, item in enumerate(value)
            for pair in _entries_of(f"{key}[{index}]", item)
        ]
    return [(key, scalar(value))]
