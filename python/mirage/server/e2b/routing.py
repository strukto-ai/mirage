import hmac
from typing import Protocol

from fastapi import Request

from mirage.server.e2b.constants import ENVD_PORT
from mirage.server.e2b.errors import SandboxNotRunning
from mirage.server.e2b.sandbox import Sandbox, Sandboxes
from mirage.server.errors import ErrorCode, HttpError


class AccessHeaders(Protocol):
    """Routing headers must retain duplicates until the singleton checks."""

    def getlist(self, key: str, /) -> list[str]: ...

    def get(self, key: str, default: str, /) -> str: ...


def sandbox_id_of(headers: AccessHeaders) -> str | None:
    ids = headers.getlist("e2b-sandbox-id")
    ports = headers.getlist("e2b-sandbox-port")
    if len(ids) != 1 or not ids[0] or ports != [ENVD_PORT]:
        return None
    return ids[0]


def _same_token(expected: str, presented: str) -> bool:
    # ASGI's Latin-1 header decoding is reversible even for non-ASCII input.
    return hmac.compare_digest(
        presented.encode("latin-1"), expected.encode("ascii")
    )


def verify_access(
    headers: AccessHeaders, lease: Sandbox | None, token: str
) -> Sandbox:
    if lease is None:
        raise SandboxNotRunning()
    if not _same_token(lease.access_token, token):
        raise HttpError(ErrorCode.UNAUTHORIZED, "invalid sandbox access token")
    scheme, _, credential = headers.get("authorization", "").partition(" ")
    if scheme.casefold() == "basic" and credential != "dXNlcjo=":
        raise HttpError(
            ErrorCode.INVALID_REQUEST,
            "only the default sandbox user is supported",
        )
    return lease


def require_sandbox(request: Request) -> Sandbox:
    """Resolve the active workspace named by authenticated envd headers.

    Args:
        request (Request): the request to an enabled sandbox data route.
    """
    headers = request.headers
    sandbox_id = sandbox_id_of(headers)
    if sandbox_id is None:
        raise HttpError(ErrorCode.INVALID_REQUEST, "invalid sandbox routing")
    tokens = headers.getlist("x-access-token")
    if len(tokens) != 1 or not tokens[0]:
        raise HttpError(ErrorCode.UNAUTHORIZED, "invalid sandbox access token")
    sandboxes: Sandboxes = request.app.state.e2b
    return verify_access(headers, sandboxes.live(sandbox_id), tokens[0])
