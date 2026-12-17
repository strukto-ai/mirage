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
from copy import deepcopy

from mirage.connections.config import check_connection_name
from mirage.connections.errors import InvalidConnection
from mirage.connections.types import Connection
from mirage.connections.validation import validate_connection


def _checked(
    connections: Mapping[str, Connection] | None,
) -> dict[str, Connection]:
    if connections is None:
        return {}
    if not isinstance(connections, Mapping):
        raise InvalidConnection("connections must be a mapping")
    result = {}
    for name, account in connections.items():
        if not isinstance(name, str):
            raise InvalidConnection("invalid connection name")
        check_connection_name(name)
        if (
            not isinstance(account, Connection)
            or not isinstance(account.type, str)
            or not isinstance(account.fields, dict)
        ):
            raise InvalidConnection("invalid connection")
        validate_connection(account.type, account.fields)
        result[name] = Connection(account.type, deepcopy(account.fields))
    return result


class ConnectionRegistry:
    """Host credentials retained by one live workspace for tool registrations.

    Args:
        connections (Mapping[str, Connection] | None): resolved host accounts.
    """

    def __init__(self, connections: Mapping[str, Connection] | None) -> None:
        self._accounts = _checked(connections)

    def for_registration(
        self, extra: Mapping[str, Connection] | None
    ) -> Mapping[str, Connection]:
        """Include accounts scoped to this call without replacing an existing one.

        Args:
            extra (Mapping[str, Connection] | None): registration-only accounts.
        """
        batch = _checked(extra)
        for name in batch:
            if name in self._accounts:
                raise InvalidConnection(f"duplicate connection {name!r}")
        return {**self._accounts, **batch}

    def close(self) -> None:
        """Release the retained credentials when the workspace closes."""
        self._accounts.clear()
