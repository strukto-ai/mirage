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

from pydantic import ValidationError

from mirage.auth.constants import CONNECTION_PROVIDERS
from mirage.auth.errors import InvalidConnection
from mirage.auth.oauth.config import OAuthConfig, carries_credentials
from mirage.auth.types import Auth
from mirage.auth.validation import (
    validate_auth_header,
    validate_connection,
    validate_credential,
    validate_token,
)
from mirage.secrets.sources import config_holds_pointer, is_config_pointer

_CLI_PROVIDERS = {
    provider.cli: kind
    for kind, provider in CONNECTION_PROVIDERS.items()
    if provider.cli is not None
}


def _check_grant(kind: str, fields: dict[str, Any]) -> None:
    # Check the same grant schema before any store I/O. Leave pointers in
    # the original input for the ordinary config resolver.
    public = fields.copy()
    for key in ("client_secret", "refresh_token"):
        if is_config_pointer(public.get(key)):
            public[key] = "<unresolved>"
    try:
        grant = OAuthConfig.model_validate(public)
    except ValidationError:
        raise InvalidConnection("invalid OAuth 2 credentials") from None
    if kind != "mcp" and not grant.token_url:
        raise InvalidConnection("OAuth 2 requires a client ID and token URL")


def _check_mcp_url(value: Any) -> None:
    if not isinstance(value, str) or not carries_credentials(value):
        raise InvalidConnection("MCP auth requires HTTPS or a local HTTP URL")


def validate_resolved_auth(name: str, config: Mapping[str, Any]) -> None:
    """Check a resolved SDK credential as strictly as a literal.

    Args:
        name (str): the native provider or registered CLI name.
        config (Mapping[str, Any]): backend settings after secret resolution.
    """
    kind = _CLI_PROVIDERS.get(name, name)
    provider = CONNECTION_PROVIDERS.get(kind)
    if provider is None:
        return
    app = config.get("app")
    if kind == "github" and isinstance(app, Mapping):
        private_key = app.get("private_key")
        if not isinstance(private_key, str) or not private_key.strip():
            raise InvalidConnection("invalid GitHub App credentials")
        return
    settings = config.get("auth") if provider.auth_types else config
    key = provider.credential
    if isinstance(settings, Mapping) and key in settings:
        scheme = settings.get("type") if provider.auth_types else None
        validate_token(settings[key], scheme)


def _authenticated(
    kind: str, auth: Auth, config: Mapping[str, Any]
) -> dict[str, Any]:
    provider = CONNECTION_PROVIDERS.get(kind)
    if (
        provider is None
        or not isinstance(auth, Mapping)
        or not isinstance(auth.get("type"), str)
    ):
        raise InvalidConnection("invalid auth for this provider")
    if config.keys() & {
        "auth",
        "oauth",
        "app",
        "token",
        "api_key",
        "apiKey",
        "headers",
        "connection",
    }:
        raise InvalidConnection(
            "auth cannot be combined with other credentials"
        )
    fields: dict[str, Any] = dict(auth)
    scheme = fields.pop("type")
    if scheme == "github_app" and kind == "github":
        permissions = fields.get("permissions", {})
        if (
            not isinstance(permissions, dict)
            or is_config_pointer(permissions)
            or not all(
                isinstance(k, str) and isinstance(v, str)
                for k, v in permissions.items()
            )
        ):
            raise InvalidConnection("invalid GitHub App permissions")
        validate_connection(
            kind,
            {f"app.{k}": v for k, v in fields.items() if k != "permissions"},
            allow_pointers=True,
        )
        return {**config, "app": fields}
    if not provider.auth_types:
        if scheme != provider.credential:
            raise InvalidConnection("auth type does not match this provider")
        validate_credential(provider, fields, allow_pointers=True)
        return {**config, **fields}
    if scheme == "oauth2":
        _check_grant(kind, fields)
        return {**config, "oauth": fields}
    fields["type"] = scheme
    validate_credential(
        provider,
        {k if k == "token" else f"auth.{k}": v for k, v in fields.items()},
        allow_pointers=True,
    )
    return {**config, "auth": fields}


def sdk_mount_auth(name: str, config: Mapping[str, Any]) -> bool:
    """Whether the SDK would translate this mount's auth before construction.

    Args:
        name (str): a VFS registry key.
        config (Mapping[str, Any]): its unmodified backend settings.
    """
    provider = CONNECTION_PROVIDERS.get(name)
    if provider is None or provider.mount is None or "auth" not in config:
        return False
    # Native MCP auth is already a backend field, including on the wire.
    auth = config["auth"]
    return not provider.auth_types or (
        isinstance(auth, Mapping)
        and (auth.get("type") == "oauth2" or "client_id" in auth)
    )


def validate_http_auth_input(config: Mapping[str, Any]) -> None:
    """Keep fetched credentials out of the public fields saved in snapshots.

    Args:
        config (Mapping[str, Any]): HTTP settings before secret resolution.
    """
    auth, oauth = config.get("auth"), config.get("oauth")
    public = {"url": config.get("url")}
    if isinstance(auth, Mapping):
        public.update({k: auth.get(k) for k in ("type", "name", "username")})
        if auth.get("type") == "header" and isinstance(auth.get("name"), str):
            validate_auth_header(auth["name"])
    if isinstance(oauth, Mapping):
        public.update(
            {k: oauth.get(k) for k in ("client_id", "token_url", "scope")}
        )
    if config_holds_pointer(public):
        raise InvalidConnection(
            "HTTP endpoints and auth metadata must be public"
        )


def vfs_input(name: str, config: dict[str, Any]) -> dict[str, Any]:
    """Translate only the registered provider's SDK auth into backend fields.

    Args:
        name (str): a VFS registry key.
        config (dict[str, Any]): backend settings and optional auth.
    """
    if not sdk_mount_auth(name, config):
        if name == "mcp":
            validate_http_auth_input(config)
        return config
    settings = config.copy()
    auth = settings.pop("auth")
    if auth is None:
        return settings
    if name == "mcp":
        _check_mcp_url(settings.get("url"))
    return _authenticated(name, auth, settings)


def resolved_vfs_input(name: str, config: dict[str, Any]) -> dict[str, Any]:
    """Prepare a direct mount, where secret pointers cannot be resolved.

    Args:
        name (str): a VFS registry key.
        config (dict[str, Any]): backend settings and optional auth.
    """
    fields = vfs_input(name, config)
    if config.get("auth") is not None:
        validate_resolved_auth(name, fields)
    return fields


def tool_input(block: Any) -> Any:
    """Normalize an SDK registration before validating the tool document.

    Args:
        block (Any): one raw registration or an already checked tool block.
    """
    if not isinstance(block, Mapping) or "auth" not in block:
        return block
    out = dict(block)
    auth = out.pop("auth")
    if auth is None:
        return out
    if "connection" in out:
        raise InvalidConnection("give auth or a connection")
    source = out.get("source")
    config = out.get("config", {})
    if (
        not isinstance(source, Mapping)
        or len(source) != 1
        or not isinstance(config, Mapping)
    ):
        raise InvalidConnection(
            "auth requires a tool source and config mapping"
        )
    kind, target = next(iter(source.items()))
    if not isinstance(target, str):
        raise InvalidConnection("auth requires a public tool source")
    if kind == "cli":
        kind = _CLI_PROVIDERS.get(target)
    elif kind not in ("mcp", "openapi", "graphql"):
        kind = None
    if kind is None:
        raise InvalidConnection("this tool source does not take auth")
    if kind == "mcp":
        _check_mcp_url(target)
    out["config"] = _authenticated(kind, auth, config)
    return out
