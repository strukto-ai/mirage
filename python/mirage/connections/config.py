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
from typing import Any

from mirage.connections.types import Connection
from mirage.connections.validation import validate_connection
from mirage.resources.constants import NAME
from mirage.secrets.sources import resolve_config_secrets
from mirage.secrets.types import ResolvedSource


def check_connection_name(name: str | None) -> str | None:
    if name is not None and (
        not isinstance(name, str) or not NAME.fullmatch(name)
    ):
        raise ValueError("invalid connection name")
    return name


def check_connections(raw: Any) -> dict[str, dict[str, Any]]:
    """Check local declarations without reading any credential source.

    Args:
        raw (Any): the workspace's connections mapping.
    """
    if not isinstance(raw, dict):
        raise ValueError("connections must be a mapping")
    for name, block in raw.items():
        if check_connection_name(name) is None:
            raise ValueError("invalid connection name")
        if not isinstance(block, dict) or not isinstance(
            block.get("type"), str
        ):
            raise ValueError("a connection needs a provider type")
        fields = {k: v for k, v in block.items() if k != "type"}
        validate_connection(block["type"], fields, allow_pointers=True)
    return raw


async def resolve_connections(
    declared: Mapping[str, dict[str, Any]],
    supplied: Mapping[str, Connection] | None,
    sources: Mapping[str, ResolvedSource] | None,
) -> dict[str, Connection]:
    """Resolve a named account once for its mounts and tool registrations.

    Args:
        declared (Mapping[str, dict[str, Any]]): local declarations.
        supplied (Mapping[str, Connection] | None): host accounts.
        sources (Mapping[str, ResolvedSource] | None): secret stores.
    """
    accounts = dict(supplied or {})
    if accounts.keys() & declared.keys():
        raise ValueError("connection declared both in config and by the host")
    for name, block in declared.items():
        fields = await resolve_config_secrets(
            block, sources, f"connections.{name}"
        )
        kind = fields.pop("type")
        validate_connection(kind, fields)
        accounts[name] = Connection(kind, fields)
    return accounts
