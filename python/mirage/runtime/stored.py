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

import json

from mirage.core.render.json import ecma_json_text
from mirage.types import JsonValue


class StoredValues:
    """What one session's programs keep for a later program, as Codex's
    code mode keeps them: ``store(key, value)`` puts a copy of a JSON
    value under a string key and ``load(key)`` gives a copy back. The
    keys and values together hold at most ``room`` bytes of JSON, each
    written as JavaScript's ``JSON.stringify`` writes it, so both hosts
    count the same bytes.

    Args:
        room (int | None): the bytes the values may hold, the workspace's
            ``max_env``; None for no cap.
    """

    def __init__(self, room: int | None = None) -> None:
        self._room = room
        self._values: dict[str, str] = {}
        self._held = 0

    def store(self, key: JsonValue, value: JsonValue) -> None:
        """Keep a copy of ``value`` under ``key``.

        Args:
            key (JsonValue): the key, a string.
            value (JsonValue): the value, one JSON can carry.

        Raises:
            TypeError: the key is not a string, or JSON cannot carry the
                value as it is: a key in it that is not a string, a
                number that is not finite, or a value JSON has no type
                for.
            ValueError: the values would pass their room.
        """
        if not isinstance(key, str):
            raise TypeError("store key must be a string")
        try:
            text = ecma_json_text(value)
        except (TypeError, ValueError):
            raise TypeError(
                f"Unable to store {ecma_json_text(key)}. "
                "Only plain serializable objects can be stored."
            ) from None
        held = self._held - self._bytes(key) + _entry_bytes(key, text)
        if self._room is not None and held > self._room:
            raise ValueError(
                f"store: the stored values would pass {self._room} bytes"
            )
        self._values[key] = text
        self._held = held

    def load(self, key: JsonValue) -> JsonValue:
        """A copy of what is stored under ``key``; None when nothing is.

        Args:
            key (JsonValue): the key, a string.

        Raises:
            TypeError: the key is not a string.
        """
        if not isinstance(key, str):
            raise TypeError("load key must be a string")
        text = self._values.get(key)
        if text is None:
            return None
        value: JsonValue = json.loads(text)
        return value

    def has(self, key: str) -> bool:
        """Whether a value is stored under ``key``.

        Args:
            key (str): the key.
        """
        return key in self._values

    def _bytes(self, key: str) -> int:
        text = self._values.get(key)
        return 0 if text is None else _entry_bytes(key, text)


def _entry_bytes(key: str, text: str) -> int:
    return len(ecma_json_text(key).encode()) + len(text.encode())
