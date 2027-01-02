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

import logging
import re
from collections.abc import Sequence
from typing import Literal

from mirage.core.openapi.constants import (
    FORM_MEDIA,
    JSON_MEDIA,
    MULTIPART_MEDIA,
    OCTET_MEDIA,
    TEXT_MEDIA,
)
from mirage.core.openapi.types import OpenAPIPart

logger = logging.getLogger(__name__)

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


def is_text(media: str) -> bool:
    """Whether a body of any other type is text a caller writes, rather than
    a file.

    Args:
        media (str): the media type, parameters allowed.
    """
    base = base_of(media)
    return (
        base.startswith("text/")
        or base in TEXT_MEDIA
        or base.endswith(("+xml", "+yaml"))
    )


# Media types of files, even one whose bytes read as text.
FILE = re.compile(r"(?:audio|font|image|video)/.*|application/pdf")
# What the files an answer may hold begin with.
HEADS = (
    (re.compile(rb"\x89PNG"), "image/png"),
    (re.compile(rb"\xff\xd8\xff"), "image/jpeg"),
    (re.compile(rb"GIF8"), "image/gif"),
    (re.compile(rb"RIFF.{4}WEBP", re.DOTALL), "image/webp"),
    (re.compile(rb"%PDF"), "application/pdf"),
)


def type_of_file(data: bytes) -> str:
    """The media type of a file nothing names one for, by what it begins
    with.

    Args:
        data (bytes): the file.
    """
    return next(
        (media for start, media in HEADS if start.match(data)), OCTET_MEDIA
    )


def answer_text(media: str, body: bytes) -> str | None:
    """An answer's text, less its last newline; None for a file: one its
    type says it is, or bytes that are not UTF-8 of a type that names no
    text.

    Args:
        media (str): the answer's media type, empty when it names none.
        body (bytes): what it carries.
    """
    named = body_kind(media) == "json" or is_text(media)
    if not named and body and FILE.fullmatch(base_of(media)):
        return None
    try:
        text = body.decode("utf-8-sig", "replace" if named else "strict")
    except UnicodeDecodeError as error:
        logger.debug("an answer is no UTF-8 text: %s", error)
        return None
    return text.removesuffix("\n") if named or "\0" not in text else None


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
