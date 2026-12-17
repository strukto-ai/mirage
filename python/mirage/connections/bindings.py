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

from mirage.connections.constants import CONNECTION_PROVIDERS
from mirage.connections.errors import InvalidConnection
from mirage.connections.types import Connection, ConnectionProvider
from mirage.connections.validation import validate_connection


def infer_vfs(kind: str) -> str:
    """Return the default VFS for a provider that supports mounts.

    Args:
        kind (str): the connection's provider type.
    """
    provider = CONNECTION_PROVIDERS.get(kind)
    if provider is None or provider.mount is None:
        raise InvalidConnection("connection provider has no default VFS")
    return kind


def connection_source(kind: str, fields: Mapping[str, Any]) -> dict[str, str]:
    """Expand a remote tool source using only its public destination.

    Args:
        kind (str): the source shorthand.
        fields (Mapping[str, Any]): the connection's public settings.
    """
    url = fields.get("url")
    spec = fields.get("spec")
    if kind == "mcp" and isinstance(url, str):
        return {"mcp": url}
    if kind == "openapi" and isinstance(spec, str):
        return {"openapi": spec}
    raise InvalidConnection("connection does not match this source")


def _account(
    name: str, connections: Mapping[str, Connection] | None
) -> tuple[Connection, ConnectionProvider]:
    account = (connections or {}).get(name)
    if account is None:
        raise InvalidConnection(f"unknown connection {name!r}")
    return account, validate_connection(account.type, account.fields)


def _credentials(
    account: Connection, provider: ConnectionProvider
) -> dict[str, Any]:
    fields = account.fields
    if account.type == "github" and "token" not in fields:
        return {
            "app": {
                k.removeprefix("app."): v.copy() if isinstance(v, list) else v
                for k, v in fields.items()
            },
        }
    if account.type in ("mcp", "openapi"):
        return {"auth": {"type": "bearer", "token": fields["token"]}}
    return {provider.credential: fields[provider.credential]}


def bind_mount(
    name: str,
    connections: Mapping[str, Connection] | None,
    vfs: str | None,
    config: Mapping[str, Any],
) -> dict[str, Any]:
    """Resolve a mount's VFS and settings without changing the document.

    Args:
        name (str): the mount's connection name.
        connections (Mapping[str, Connection] | None): host credentials.
        vfs (str | None): an explicit backend, if present.
        config (Mapping[str, Any]): the mount's public settings.
    """
    account, provider = _account(name, connections)
    backend = infer_vfs(account.type)
    if vfs is not None and vfs != backend:
        raise InvalidConnection(f"connection {name!r} does not match this VFS")
    if config.keys() - (provider.mount or ()):
        raise InvalidConnection("unsupported connection setting")
    settings = {**config, **_credentials(account, provider)}
    if backend == "mcp":
        settings["url"] = account.fields["url"]
    return {"vfs": backend, "config": settings}


def bind_tool(
    name: str,
    connections: Mapping[str, Connection] | None,
    source: str | Mapping[str, Any],
    config: Mapping[str, Any],
) -> dict[str, Any]:
    """Bind a tool only to its account CLI or pinned remote endpoint.

    Args:
        name (str): the tool's connection name.
        connections (Mapping[str, Connection] | None): host credentials.
        source (str | Mapping[str, Any]): the source or remote shorthand.
        config (Mapping[str, Any]): the tool's public settings.
    """
    account, provider = _account(name, connections)
    expected = (
        {"cli": provider.cli}
        if provider.cli is not None
        else connection_source(account.type, account.fields)
    )
    if isinstance(source, str):
        source = connection_source(source, account.fields)
    if source != expected:
        raise InvalidConnection(
            f"connection {name!r} does not match this source or destination"
        )
    if config.keys() - provider.tool:
        raise InvalidConnection("unsupported connection setting")
    settings = {**config, **_credentials(account, provider)}
    if account.type == "openapi":
        settings["base_url"] = account.fields["base_url"]
    return {"source": expected, "config": settings}
