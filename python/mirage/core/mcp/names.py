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

import re
from urllib.parse import unquote

from mirage.core.mcp.constants import (
    EMPTY,
    OPAQUE,
    RESOURCES_DIR,
    SKILL_SCHEME,
    SKILLS_DIR,
    SUFFIX,
    VALUE,
)

_URI = re.compile(
    r"([A-Za-z][A-Za-z0-9+.\-]*):(//([^/?#]*))?([^?#]*)([?#].*)?"
)
# Characters a name never keeps as written: a slash, which would split it, a
# percent and a tilde, which the names' own escapes use, and control
# characters.
_KEPT_OUT = re.compile(r"[/%~\x00-\x1f\x7f]")


def _part(text: str) -> str:
    """One URI part as a name: empty as ``~empty``, a dot segment and
    every slash, percent, tilde and control character percent-encoded."""
    if text == "":
        return EMPTY
    if text in (".", ".."):
        return "%2E" * len(text)
    return _KEPT_OUT.sub(lambda m: f"%{ord(m.group()):02X}", text)


def segments_of(uri: str) -> tuple[str, ...] | None:
    """The path a resource takes under the mount, part by part: a skill's
    ``skill://<name>/<file>`` under ``skills/<name>/``, any other under
    ``resources/<scheme>/<authority>/`` and its path; a URI with no
    ``//`` keeps the rest as one part under ``~opaque``, a query or
    fragment stays on the last part after ``~suffix``. None for text
    that is not a URI.

    Args:
        uri (str): the resource's URI.
    """
    found = _URI.fullmatch(uri)
    if found is None:
        return None
    scheme, slashes, authority, path, suffix = found.groups()
    skill = (
        slashes is not None
        and scheme == SKILL_SCHEME
        and bool(authority)
        and path.startswith("/")
    )
    if slashes is None:
        named = [_part(scheme), OPAQUE, _part(path)]
    elif skill:
        named = [_part(part) for part in [authority, *path[1:].split("/")]]
    else:
        rest = path[1:].split("/") if path.startswith("/") else [path]
        parts = [scheme, authority, *([] if path == "" else rest)]
        named = [_part(part) for part in parts]
    if suffix:
        named[-1] = f"{named[-1]}{SUFFIX}{_part(suffix)}"
    return (SKILLS_DIR if skill else RESOURCES_DIR, *named)


def _text(name: str) -> str:
    return "" if name == EMPTY else unquote(name)


def uri_of(segments: tuple[str, ...]) -> str | None:
    """The URI a path under the mount names, the inverse of
    ``segments_of``; a trailing ``~value`` names the bytes of a resource
    that is also a directory. None for a path no URI takes, and for a
    second spelling of one that does (``%61pple.txt`` for ``apple.txt``),
    which would reach a file past a check made on its listed path.

    Args:
        segments (tuple[str, ...]): the path's parts under the mount.
    """
    if segments and segments[-1] == VALUE:
        segments = segments[:-1]
    uri = _spelled(segments)
    if uri is None or segments_of(uri) != tuple(segments):
        return None
    return uri


def _spelled(segments: tuple[str, ...]) -> str | None:
    if len(segments) < 2:
        return None
    top, *named = segments
    suffix = ""
    last, mark, tail = named[-1].partition(SUFFIX)
    if mark:
        named[-1], suffix = last, _text(tail)
    if top == SKILLS_DIR:
        path = "/".join(_text(part) for part in named[1:])
        return f"{SKILL_SCHEME}://{_text(named[0])}/{path}{suffix}"
    if top != RESOURCES_DIR or len(named) < 2:
        return None
    scheme, authority, *rest = named
    if authority == OPAQUE:
        return f"{_text(scheme)}:{'/'.join(_text(p) for p in rest)}{suffix}"
    path = "".join(f"/{_text(part)}" for part in rest)
    return f"{_text(scheme)}://{_text(authority)}{path}{suffix}"
