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

from collections.abc import Sequence
from typing import Literal

from mirage.core.openapi.constants import (
    FORM_MEDIA,
    JSON_MEDIA,
    MULTIPART_MEDIA,
    OCTET_MEDIA,
)
from mirage.core.openapi.types import OpenAPIPart

BodyKind = Literal["json", "form", "multipart", "raw"]


def base_of(media: str) -> str:
    """A media type without its parameters, lower case.

    Args:
        media (str): the media type, parameters allowed.
    """
    return media.split(";")[0].strip().lower()


def body_kind(media: str | None) -> BodyKind | None:
    """How a body of this media type is sent: as JSON, a URL-encoded
    form, multipart parts, or any other type's bytes as given.

    Args:
        media (str | None): the media type, parameters allowed; None for
            an operation without a body.
    """
    if media is None:
        return None
    base = base_of(media)
    if base in (JSON_MEDIA, "text/json") or base.endswith("+json"):
        return "json"
    if base == FORM_MEDIA:
        return "form"
    if base == MULTIPART_MEDIA:
        return "multipart"
    return "raw"


def sent_type(media: str) -> str:
    """The Content-Type a raw body is sent with: its media type, or
    ``application/octet-stream`` for a range such as ``*/*``.

    Args:
        media (str): the media type the spec names.
    """
    return OCTET_MEDIA if "*" in base_of(media) else media


def _quoted(text: str) -> str:
    """A name or filename as a multipart header quotes it: ``"``, CR and
    LF percent-encoded, as browsers send them."""
    return text.replace('"', "%22").replace("\r", "%0D").replace("\n", "%0A")


def multipart_body(parts: Sequence[OpenAPIPart], boundary: str) -> bytes:
    """A ``multipart/form-data`` body: each part under its own
    Content-Disposition, with its Content-Type when it has one.

    Args:
        parts (Sequence[OpenAPIPart]): the parts, in order.
        boundary (str): the delimiter, which no part may hold.
    """
    out = bytearray()
    for part in parts:
        disposition = f'form-data; name="{_quoted(part.name)}"'
        if part.filename is not None:
            disposition += f'; filename="{_quoted(part.filename)}"'
        out += (
            f"--{boundary}\r\nContent-Disposition: {disposition}\r\n".encode()
        )
        if part.content_type is not None:
            out += f"Content-Type: {part.content_type}\r\n".encode()
        out += b"\r\n" + part.data + b"\r\n"
    out += f"--{boundary}--\r\n".encode()
    return bytes(out)
