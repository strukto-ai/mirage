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
from collections.abc import Mapping
from typing import Any
from urllib.parse import unquote

from mirage.core.openapi.errors import OpenAPISpecError

logger = logging.getLogger(__name__)


def decoded_pointer(pointer: str) -> str:
    """A JSON pointer percent-decoded (RFC 6901 in a URI fragment); one that
    is not valid UTF-8, or holds a stray ``%``, stays as written.

    Args:
        pointer (str): the pointer as the ``$ref`` spells it.
    """
    if re.search(r"%(?![0-9A-Fa-f]{2})", pointer):
        return pointer
    try:
        return unquote(pointer, errors="strict")
    except UnicodeDecodeError as error:
        logger.debug("keeping $ref %s as written: %s", pointer, error)
        return pointer


def pointer(document: Mapping[str, Any], ref: Any) -> Any:
    """What a ``$ref`` points at.

    Args:
        document (Mapping[str, Any]): the spec.
        ref (Any): the reference.

    Raises:
        OpenAPISpecError: it points outside the document, or at nothing.
    """
    if not isinstance(ref, str) or not ref.startswith("#/"):
        shown = ref if isinstance(ref, str) else ""
        raise OpenAPISpecError(f"only local $ref is supported: {shown!r}")
    current: Any = document
    for part in decoded_pointer(ref[2:]).split("/"):
        key = part.replace("~1", "/").replace("~0", "~")
        if isinstance(current, dict) and key in current:
            current = current[key]
        elif (
            isinstance(current, list)
            and len(key) <= len(str(len(current)))
            and re.fullmatch(r"0|[1-9][0-9]*", key)
            and (index := int(key)) < len(current)
        ):
            current = current[index]
        else:
            raise OpenAPISpecError(f"$ref {ref!r} points at nothing")
    return current


def resolved(
    document: Mapping[str, Any], node: Any, seen: tuple[str, ...] = ()
) -> dict[str, Any]:
    """A mapping with its own chain of ``$ref``s followed, the keys written
    beside each kept over its target's; what it holds stays as written.

    Args:
        document (Mapping[str, Any]): the spec.
        node (Any): the mapping, or a reference to one.
        seen (tuple[str, ...]): the references already followed.

    Raises:
        OpenAPISpecError: it is no mapping, or a reference points at
            nothing, at no mapping, or back at itself.
    """
    if not isinstance(node, dict):
        raise OpenAPISpecError("not a mapping")
    if "$ref" not in node:
        return node
    ref = node["$ref"]
    target = pointer(document, ref)
    if ref in seen:
        raise OpenAPISpecError(f"$ref {seen[0]!r} refers back to itself")
    if not isinstance(target, dict):
        raise OpenAPISpecError(f"$ref {ref!r} is not a mapping")
    own = {key: value for key, value in node.items() if key != "$ref"}
    return {**resolved(document, target, (*seen, ref)), **own}
