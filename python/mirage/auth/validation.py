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

from mirage.auth.constants import CONNECTION_PROVIDERS
from mirage.auth.errors import InvalidConnection
from mirage.auth.http import http_endpoint
from mirage.auth.types import ConnectionProvider
from mirage.core.api.constants import HEADER_NAME, HEADER_VALUE
from mirage.secrets.sources import is_config_pointer
from mirage.types import JsonValue

# Reserve routing, framing, browser-controlled and MCP transport headers.
_RESERVED_HEADERS = frozenset(
    "accept authorization connection cookie cookie2 date dnt expect forwarded "
    "host keep-alive last-event-id origin referer set-cookie te trailer "
    "transfer-encoding upgrade user-agent via x-method-override x-real-ip".split()
)
_RESERVED_PREFIXES = (
    "accept-",
    "access-control-",
    "cf-",
    "content-",
    "mcp-",
    "proxy-",
    "sec-",
    "x-forwarded-",
    "x-http-",
    "x-original-",
    "x-rewrite-",
)


def validate_auth_header(name: str) -> None:
    """Check the custom header a credential may occupy.

    Args:
        name (str): a requested HTTP header name.
    """
    normalized = name.lower().replace("_", "-")
    if (
        not HEADER_NAME.fullmatch(name)
        or normalized.startswith("-")
        or normalized in _RESERVED_HEADERS
        or normalized.startswith(_RESERVED_PREFIXES)
    ):
        raise InvalidConnection("header auth requires a safe auth.name")


def _auth_fields(
    provider: ConnectionProvider, fields: Mapping[str, JsonValue]
) -> set[str]:
    if not provider.auth_types:
        return set()
    method = fields.get("auth.type", provider.auth_types[0])
    if method not in provider.auth_types:
        raise InvalidConnection("invalid connection auth.type")
    allowed = {"auth.type"}
    if method == "header":
        name = fields.get("auth.name")
        if not isinstance(name, str):
            raise InvalidConnection("header auth requires a safe auth.name")
        validate_auth_header(name)
        allowed.add("auth.name")
    elif method == "basic":
        user = fields.get("auth.username")
        if (
            not isinstance(user, str)
            or not HEADER_VALUE.fullmatch(user)
            or ":" in user
        ):
            raise InvalidConnection(
                "basic auth requires a valid auth.username"
            )
        allowed.add("auth.username")
    return allowed


def _endpoint(value: str) -> bool:
    prefix = "https://"
    if not value.startswith(prefix):
        return False
    if "?" in value or "#" in value or "\\" in value:
        return False
    # URL parsers decode the host. Only the path may contain escapes.
    authority = value.removeprefix(prefix).partition("/")[0]
    return "%" not in authority and http_endpoint(value) is not None


def _positive_id(value: JsonValue) -> bool:
    return (
        isinstance(value, int)
        and not isinstance(value, bool)
        and 0 < value <= 2**53 - 1
    )


def _github_app(fields: Mapping[str, JsonValue]) -> None:
    app_id = fields.get("app.app_id")
    installation = fields.get("app.installation_id")
    repos = fields.get("app.repositories")
    allowed = {
        "app.app_id",
        "app.installation_id",
        "app.repositories",
    }
    if (
        set(fields) - allowed
        or not (
            _positive_id(app_id) or isinstance(app_id, str) and app_id.strip()
        )
        or not _positive_id(installation)
    ):
        raise InvalidConnection("invalid GitHub App credentials")
    if "app.repositories" in fields and (
        not isinstance(repos, list)
        or not repos
        or not all(isinstance(r, str) and r.strip() for r in repos)
    ):
        raise InvalidConnection("invalid app.repositories")


def provider_endpoints(
    kind: str, fields: Mapping[str, JsonValue]
) -> dict[str, str]:
    """Read only the provider's public destinations before admission.

    Args:
        kind (str): the provider type.
        fields (Mapping[str, JsonValue]): the stored fields.
    """
    provider = CONNECTION_PROVIDERS.get(kind)
    if provider is None:
        raise InvalidConnection("invalid connection fields")
    urls: dict[str, str] = {}
    for name in provider.endpoints:
        url = fields.get(name)
        if not isinstance(url, str) or not _endpoint(url):
            raise InvalidConnection(
                f"{name} must be an HTTPS URL without credentials, "
                "query or fragment",
            )
        urls[name] = url
    return urls


def _validate_settings(kind: str, fields: Mapping[str, JsonValue]) -> None:
    urls = provider_endpoints(kind, fields)
    allowed = _auth_fields(CONNECTION_PROVIDERS[kind], fields)
    if fields.keys() - urls.keys() - allowed:
        raise InvalidConnection("invalid connection fields")


def validate_public_connection(
    kind: str, fields: Mapping[str, JsonValue]
) -> None:
    """Validate a record that survived deletion of its credentials.

    Args:
        kind (str): the provider type.
        fields (Mapping[str, JsonValue]): only the public settings.
    """
    if kind == "github" and fields:
        _github_app(fields)
    else:
        _validate_settings(kind, fields)


def validate_connection(
    kind: str, fields: Mapping[str, JsonValue], *, allow_pointers: bool = False
) -> ConnectionProvider:
    """Validate a connection without quoting any of its values.

    Args:
        kind (str): the provider type.
        fields (Mapping[str, JsonValue]): all fields, including credentials.
        allow_pointers (bool): accept secret references during YAML validation.
    """
    provider = CONNECTION_PROVIDERS.get(kind)
    if provider is None:
        raise InvalidConnection("invalid connection fields")
    if kind == "github" and "token" not in fields:
        key = fields.get("app.private_key")
        if not (
            (isinstance(key, str) and key.strip())
            or (allow_pointers and is_config_pointer(key))
        ):
            raise InvalidConnection("invalid GitHub App credentials")
        _github_app(
            {k: v for k, v in fields.items() if k != "app.private_key"}
        )
        return provider
    urls = provider_endpoints(kind, fields)
    validate_credential(
        provider,
        {k: v for k, v in fields.items() if k not in urls},
        allow_pointers=allow_pointers,
    )
    return provider


def validate_token(
    token: JsonValue, scheme: JsonValue, *, allow_pointers: bool = False
) -> None:
    """Basic encodes the password before it reaches the header.

    Args:
        token (JsonValue): the credential or secret reference.
        scheme (JsonValue): the HTTP auth type, if specified.
        allow_pointers (bool): accept a reference before resolution.
    """
    if allow_pointers and is_config_pointer(token):
        return
    if not isinstance(token, str) or (
        scheme != "basic" and not HEADER_VALUE.fullmatch(token)
    ):
        raise InvalidConnection("invalid connection token")


def validate_credential(
    provider: ConnectionProvider,
    fields: Mapping[str, JsonValue],
    *,
    allow_pointers: bool,
) -> None:
    """Validate a token and its authentication settings independently of URLs.

    Args:
        provider (ConnectionProvider): the native or HTTP provider.
        fields (Mapping[str, JsonValue]): its credential and auth settings.
        allow_pointers (bool): allow a secret reference in the token field.
    """
    if provider.credential not in fields:
        raise InvalidConnection("invalid connection fields")
    validate_token(
        fields[provider.credential],
        fields.get("auth.type"),
        allow_pointers=allow_pointers,
    )
    if fields.keys() - {provider.credential} - _auth_fields(provider, fields):
        raise InvalidConnection("invalid connection fields")
