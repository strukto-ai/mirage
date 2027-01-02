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

from mirage.auth.constants import CONNECTION_PROVIDERS
from mirage.auth.errors import InvalidConnection
from mirage.auth.types import Connection, ConnectionProvider
from mirage.auth.validation import validate_connection
from mirage.core.api.constants import HTTP_URL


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
    endpoint = fields.get("base_url")
    if kind == "graphql" and isinstance(endpoint, str):
        return {"graphql": endpoint}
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
    token = fields[provider.credential]
    if not provider.auth_types:
        return {provider.credential: token}
    auth = {
        key.removeprefix("auth."): value
        for key, value in fields.items()
        if key.startswith("auth.")
    }
    return {"auth": {"type": provider.auth_types[0], "token": token, **auth}}


def mount_target(
    name: str,
    kind: str,
    fields: Mapping[str, Any],
    vfs: str | None,
    config: Mapping[str, Any],
) -> dict[str, Any]:
    """Resolve the backend and public settings for admission and binding.

    Args:
        name (str): the connection name.
        kind (str): the provider type.
        fields (Mapping[str, Any]): the account's public destinations.
        vfs (str | None): the caller's backend, when explicit.
        config (Mapping[str, Any]): the caller's mount settings.
    """
    backend = infer_vfs(kind)
    if vfs is not None and vfs != backend:
        raise InvalidConnection(f"connection {name!r} does not match this VFS")
    provider = CONNECTION_PROVIDERS[kind]
    if config.keys() - (provider.mount or ()):
        raise InvalidConnection("unsupported connection setting")
    settings = dict(config)
    if "url" in provider.endpoints:
        settings["url"] = fields["url"]
    return {"vfs": backend, "config": settings}


def tool_target(
    name: str,
    kind: str,
    fields: Mapping[str, Any],
    source: str | Mapping[str, Any],
    config: Mapping[str, Any],
) -> dict[str, Any]:
    """Resolve the source and public settings for admission and binding.

    Args:
        name (str): the connection name.
        kind (str): the provider type.
        fields (Mapping[str, Any]): the account's public destinations.
        source (str | Mapping[str, Any]): the source or remote shorthand.
        config (Mapping[str, Any]): the caller's tool settings.
    """
    provider = CONNECTION_PROVIDERS[kind]
    if isinstance(source, str):
        source = connection_source(source, fields)
    document = source.get("graphql")
    if (
        kind == "graphql"
        and isinstance(document, str)
        and document.strip()
        and not HTTP_URL.fullmatch(document.strip())
    ):
        expected = {"graphql": document}
    elif provider.cli is not None:
        expected = {"cli": provider.cli}
    else:
        expected = connection_source(kind, fields)
    if source != expected:
        raise InvalidConnection(
            f"connection {name!r} does not match this source or destination"
        )
    if config.keys() - provider.tool:
        raise InvalidConnection("unsupported connection setting")
    settings = dict(config)
    if "base_url" in provider.endpoints:
        settings["base_url"] = fields["base_url"]
    return {"source": expected, "config": settings}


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
    target = mount_target(name, account.type, account.fields, vfs, config)
    target["config"].update(_credentials(account, provider))
    return target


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
    target = tool_target(name, account.type, account.fields, source, config)
    target["config"].update(_credentials(account, provider))
    return target
