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
import logging
import re
from collections.abc import Iterable, Mapping
from typing import Any

from mirage.core.api.constants import ERROR_CHARS
from mirage.errors.types import FileTooLargeError
from mirage.secrets.summary import mask_values
from mirage.utils.records import as_object

logger = logging.getLogger(__name__)


class ApiError(Exception):
    """A service answered a call with an error.

    The one base every backend's service error shares, so a caller
    catches any of them by one type and reads the status the same way.
    A service's own error code stays on its subclass, under the name the
    service gives it.

    Args:
        message (str): the failure, in the service's words where it gave
            any.
        status (int | None): the HTTP status, None when the failure
            carried none (an ``ok: false`` payload, a body that is not
            the expected shape).
    """

    def __init__(self, message: str, status: int | None = None) -> None:
        super().__init__(message)
        self.status = status


def http_message(status: int, body: str, retry_after: str | None) -> str:
    """A failed call as one line.

    Args:
        status (int): the HTTP status.
        body (str): what the service said.
        retry_after (str | None): how long it asks to wait.
    """
    wait = "" if retry_after is None else f" (Retry-After: {retry_after})"
    return f"HTTP {status}{wait}" + (f": {body}" if body else "")


def brief_error(text: str) -> str:
    """As much of an error's text as a tool's answer quotes: none of a web
    page, and ``ERROR_CHARS`` of anything else.

    Args:
        text (str): what the service said.
    """
    if re.match(r"\s*<(?:!doctype html|html)\b", text, re.IGNORECASE):
        return ""
    return text if len(text) <= ERROR_CHARS else f"{text[:ERROR_CHARS]}…"


# The name of a header that holds a credential.
CREDENTIAL = re.compile("auth|cookie|key|password|secret|token", re.IGNORECASE)


def header_secrets(headers: Mapping[str, str]) -> tuple[str, ...]:
    """Collect credentials a service might echo, with or without a scheme.

    Args:
        headers (Mapping[str, str]): the request headers.
    """
    values: list[str] = []
    for name, value in headers.items():
        if not CREDENTIAL.search(name):
            continue
        values.append(value)
        if name.lower().endswith("authorization") and " " in value:
            values.append(value.partition(" ")[2].strip())
    return tuple(values)


def _hex(value: int, width: int) -> str:
    """A number in hex digits of either case, for a pattern."""
    digits = f"{value:0{width}x}"
    return re.sub("[a-f]", lambda m: f"[{m[0]}{m[0].upper()}]", digits)


# What JSON writes after a backslash for the characters it has a short escape
# for.
ESCAPES = {
    '"': '"',
    "\\": r"\\",
    "/": "/",
    "\b": "b",
    "\f": "f",
    "\n": "n",
    "\r": "r",
    "\t": "t",
}


def _written(char: str) -> str:
    """A pattern for a character as a service may write it: as it is,
    percent-encoded, or as JSON escapes it."""
    utf16 = char.encode("utf-16-be")
    units = [
        int.from_bytes(utf16[at : at + 2]) for at in range(0, len(utf16), 2)
    ]
    escaped = "".join(rf"\\u{_hex(unit, 4)}" for unit in units)
    percent = "".join(f"%{_hex(byte, 2)}" for byte in char.encode())
    ways = [re.escape(char), percent, escaped]
    if char in ESCAPES:
        ways.insert(0, rf"\\{ESCAPES[char]}")
    return f"(?:{'|'.join(ways)})"


def without_secrets(text: str, secrets: Iterable[str]) -> str:
    """What a service said with each secret replaced by ``***``, however it
    wrote them; the longest first, so one that holds another is masked
    whole.

    Args:
        text (str): what the service said.
        secrets (Iterable[str]): the credentials it may echo.
    """
    patterns = [
        "".join(map(_written, secret))
        for secret in sorted({*secrets} - {""}, key=len, reverse=True)
    ]
    return re.sub("|".join(patterns), "***", text) if patterns else text


def mask_error(value: Any, secrets: tuple[str, ...]) -> Any:
    """Remove credentials from a decoded service error, including details.

    Args:
        value (Any): JSON from an error response.
        secrets (tuple[str, ...]): the credentials used for the request.
    """
    if isinstance(value, str):
        return mask_values(value, secrets)
    if isinstance(value, list):
        return [mask_error(item, secrets) for item in value]
    if isinstance(value, dict):
        return {
            mask_values(name, secrets): mask_error(item, secrets)
            for name, item in value.items()
        }
    return value


def error_body(text: str) -> dict[str, Any]:
    """The JSON object an error answer carries, else an empty one.

    Args:
        text (str): the answer's body.
    """
    try:
        return as_object(json.loads(text))
    except (ValueError, RecursionError):
        logger.debug("an error body is not JSON")
        return {}


class PaginationStalledError(RuntimeError):
    """A paginated endpoint handed back a cursor it had already sent.

    Following it would request a page already collected, forever; stopping
    quietly would return a listing that looks complete and is not. Either
    way the caller would be misled, so the walk fails instead.

    Args:
        cursor (str): the cursor that came back a second time.
    """

    def __init__(self, cursor: str) -> None:
        super().__init__(
            f"pagination did not advance: cursor {cursor!r} came back twice"
        )
        self.cursor = cursor


class ResponseTooLargeError(FileTooLargeError):
    """A buffered response exceeded its decoded-byte limit.

    The workspace max_body_bytes bounds the per-call cap; the workspace
    memory budget applies independently.

    Args:
        limit (int): the maximum bytes the read was allowed to retain.
    """

    def __init__(self, limit: int) -> None:
        super().__init__(f"API response body exceeds {limit} bytes")
        self.limit = limit
