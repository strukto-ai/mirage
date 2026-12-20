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
from collections.abc import Iterator, Mapping
from dataclasses import dataclass
from typing import TypeGuard
from urllib.parse import unquote_plus, urlsplit

from mirage.core.openapi.constants import (
    CURSOR_WORDS,
    LAST_PAGE_KEYS,
    MORE_KEYS,
    NON_RECORD_KEYS,
    OFFSET_PARAMS,
    PAGE_KEYS,
    PAGE_PARAMS,
    PREVIOUS_WORDS,
    RECORD_KEYS,
    SIZE_PARAMS,
    START_AFTER_PARAMS,
    TOTAL_KEYS,
    TOTAL_PAGE_KEYS,
)
from mirage.core.openapi.types import OpenAPIBinding, OpenAPIOperation
from mirage.types import JsonValue

logger = logging.getLogger(__name__)


@dataclass(frozen=True)
class NextPage:
    """Where the next page is: a URL the answer named, or the same call
    with one argument changed.

    Args:
        url (str | None): the URL to GET, possibly relative to the page's.
        arguments (dict[str, JsonValue] | None): the call's arguments for
            the next page.
    """

    url: str | None = None
    arguments: dict[str, JsonValue] | None = None


def next_page(
    operation: OpenAPIOperation,
    arguments: Mapping[str, JsonValue],
    page: JsonValue,
    headers: Mapping[str, str],
) -> NextPage | None:
    """The next page after ``page``, searched for in this order: a
    ``Link`` header's ``rel="next"``; then, unless the page is empty or
    says it has no more, a next-page URL in the body; a next value in the
    body that matches one of the operation's query parameters; a page
    number parameter, past the body's page count; an offset parameter,
    advanced by the page's records; a ``starting_after`` parameter, set
    to the last record's id. None when nothing says there is a next page.

    Args:
        operation (OpenAPIOperation): the operation called.
        arguments (Mapping[str, JsonValue]): the call's arguments.
        page (JsonValue): the answer's body, parsed.
        headers (Mapping[str, str]): the answer's headers, names lower
            case.
    """
    link = headers.get("link")
    if link:
        return _link_next(link)
    records = records_of(page)
    if records == [] or _no_more(page):
        return None
    url = _body_link(page)
    if url is not None:
        return NextPage(url=url)
    query = [b for b in operation.bindings if b.location == "query"]
    cursor = _cursor(page, query)
    if cursor is not None:
        binding, value = cursor
        if value is None or value == "" or value == arguments.get(binding.key):
            return None
        return NextPage(arguments={**arguments, binding.key: value})
    for step in (_page_number, _offset, _start_after):
        found = step(operation, arguments, page, records, query)
        if found is not None:
            return found
    return None


def records_of(page: JsonValue) -> list[JsonValue] | None:
    """A page's records: the page itself when it is a list, else the list
    under a records key (``data``, ``items``, ...) at the top or one level
    down, else the one list at the top; None when there is none.

    Args:
        page (JsonValue): the answer's body, parsed.
    """
    if isinstance(page, list):
        return page
    if not _is_object(page):
        return None
    for key, value in page.items():
        if _norm(key) in RECORD_KEYS and isinstance(value, list):
            return value
    for key, value in page.items():
        if isinstance(value, dict) and _norm(key) not in NON_RECORD_KEYS:
            for inner, item in value.items():
                if _norm(inner) in RECORD_KEYS and isinstance(item, list):
                    return item
    lists = [
        value
        for key, value in page.items()
        if isinstance(value, list) and _norm(key) not in NON_RECORD_KEYS
    ]
    return lists[0] if len(lists) == 1 else None


def _is_object(value: JsonValue) -> TypeGuard[dict[str, JsonValue]]:
    return isinstance(value, dict)


def _norm(name: str) -> str:
    """A name in lower case with only its letters and digits, so
    ``next_cursor``, ``nextCursor`` and ``page[cursor]`` compare."""
    return re.sub(r"[^a-z0-9]", "", name.lower())


def _link_next(link: str) -> NextPage | None:
    """The ``rel="next"`` target of a ``Link`` header, unless the link
    says it has no results (Sentry's ``results="false"``)."""
    for entry in re.finditer(r"<([^>]*)>((?:\s*;\s*[^,;<]+)*)", link):
        params = {
            name.strip().lower(): value.strip().strip('"')
            for name, _, value in (
                part.partition("=") for part in entry.group(2).split(";")
            )
            if name.strip()
        }
        if "next" not in params.get("rel", "").lower().split():
            continue
        if params.get("results", "").lower() == "false":
            return None
        return NextPage(url=entry.group(1))
    return None


def _scalars(
    page: JsonValue, depth: int = 0
) -> Iterator[tuple[str, JsonValue]]:
    """Every key and value in a page's objects, outside its lists, the
    top level first."""
    if not isinstance(page, dict) or depth > 4:
        return
    nested: list[JsonValue] = []
    for key, value in page.items():
        if isinstance(value, dict):
            nested.append(value)
        elif not isinstance(value, list):
            yield key, value
    for value in nested:
        yield from _scalars(value, depth + 1)


def arguments_at(
    operation: OpenAPIOperation,
    arguments: Mapping[str, JsonValue],
    url: str,
) -> dict[str, JsonValue]:
    """The arguments a followed page URL stands at: each query param it
    carries in place of the run's, read back the way the request writes
    it, so a later page the arguments advance continues from that page
    rather than from the first. An object keeps the run's value.

    Args:
        operation (OpenAPIOperation): the operation.
        arguments (Mapping[str, JsonValue]): the run's arguments.
        url (str): the page's URL.
    """
    pairs = [
        (_decoded(name), raw)
        for name, _, raw in (
            pair.partition("=")
            for pair in urlsplit(url).query.split("&")
            if pair
        )
    ]
    moved = dict(arguments)
    for binding in operation.bindings:
        raws = [raw for name, raw in pairs if name == binding.name]
        if binding.location != "query" or not raws:
            continue
        schema = _schema_of(operation, binding.key)
        if binding.style != "json" and _typed(schema, ("object",)):
            continue
        moved[binding.key] = _carried(binding, schema, raws)
    return moved


def _decoded(raw: str) -> str:
    """A query text decoded as a form decodes it: ``+`` a space, ``%XX``
    its byte.

    Args:
        raw (str): the text as the URL carries it.
    """
    return unquote_plus(raw)


def _carried(
    binding: OpenAPIBinding,
    schema: Mapping[str, JsonValue],
    raws: list[str],
) -> JsonValue:
    """The value a query param's raw texts stand for: JSON for one written
    as ``content``, a JSON null included; for a list, each repeated value,
    or the one value split where its style joins it before each item is
    decoded, so an encoded separator inside an item stays (a list written
    as an ``anyOf`` or ``oneOf`` branch too, beside ``null`` or one item);
    else the last text, a whole number where the param is numeric."""
    texts = [_decoded(raw) for raw in raws]
    if binding.style == "json":
        try:
            decoded: JsonValue = json.loads(texts[-1])
        except ValueError:
            logger.debug("%s: a carried value is not JSON", binding.name)
            return texts[-1]
        return decoded
    listed = _typed(schema, ("array",))
    if listed is None:
        return _number_or_text(schema, texts[-1])
    if binding.style == "form" and binding.explode:
        items = texts
    else:
        joins = {"spaceDelimited": r"%20|\+", "pipeDelimited": r"%7[Cc]|\|"}
        joined = joins.get(str(binding.style), ",")
        items = (
            [_decoded(part) for part in re.split(joined, raws[-1])]
            if raws[-1]
            else []
        )
    item = listed.get("items")
    return [
        _number_or_text(item if isinstance(item, dict) else {}, text)
        for text in items
    ]


def _number_or_text(schema: Mapping[str, JsonValue], text: str) -> JsonValue:
    return (
        int(text)
        if _numeric(schema) and re.fullmatch(r"-?\d+", text)
        else text
    )


def _no_more(page: JsonValue) -> bool:
    """Whether a page says it is the last: ``has_more: false`` or alike."""
    return any(
        _norm(key) in MORE_KEYS and value is False
        for key, value in _scalars(page)
    )


def _is_url(value: JsonValue) -> bool:
    """Whether a value is a URL, absolute or relative to the page's own
    (``/x``, ``?page=2``, ``./x``, ``../x``), rather than a cursor."""
    return isinstance(value, str) and value.startswith(
        ("http://", "https://", "/", "?", "./", "../")
    )


def _body_link(page: JsonValue, depth: int = 0) -> str | None:
    """A next-page URL in the body: under a key holding ``next`` (``next``,
    ``nextLink``, ``links.next``, ``next.href``), outside its lists."""
    if not isinstance(page, dict) or depth > 4:
        return None
    for key, value in page.items():
        if "next" not in _norm(key):
            continue
        if _is_url(value):
            return str(value)
        if isinstance(value, dict):
            for inner in ("href", "url"):
                if _is_url(value.get(inner)):
                    return str(value[inner])
    for value in page.values():
        found = _body_link(value, depth + 1)
        if found is not None:
            return found
    return None


def _cursor_like(name: str) -> bool:
    norm = _norm(name)
    return any(word in norm for word in CURSOR_WORDS) and not any(
        word in norm for word in PREVIOUS_WORDS
    )


def _matches(key: str, param: str) -> bool:
    """Whether a body key names the value a query parameter takes: the
    same name, ``next`` and the name, or one ending with the other."""
    k, p = _norm(key), _norm(param)
    return (
        bool(k)
        and bool(p)
        and (
            k == p
            or k == f"next{p}"
            or (min(len(k), len(p)) >= 4 and (k.endswith(p) or p.endswith(k)))
        )
    )


def _cursor(
    page: JsonValue, query: list[OpenAPIBinding]
) -> tuple[OpenAPIBinding, JsonValue] | None:
    """The query parameter a next value in the body feeds, and that
    value: a key matched to a parameter by name, else the one cursor-like
    key and the one cursor-like parameter. A key naming the next value
    (``next_cursor``) wins over one that may echo the current
    (``cursor``). A null value says there is no next page."""
    found = sorted(
        (
            (key, value)
            for key, value in _scalars(page)
            if _cursor_like(key)
            and not isinstance(value, bool)
            and (value is None or isinstance(value, (str, int, float)))
        ),
        key=lambda pair: not _norm(pair[0]).startswith("next"),
    )
    for key, value in found:
        for binding in query:
            if _matches(key, binding.name):
                return binding, value
    cursors = [b for b in query if _cursor_like(b.name)]
    if len(found) == 1 and len(cursors) == 1:
        return cursors[0], found[0][1]
    return None


def _schema_of(
    operation: OpenAPIOperation, key: str
) -> Mapping[str, JsonValue]:
    properties = operation.input_schema.get("properties")
    schema = properties.get(key) if isinstance(properties, dict) else None
    return schema if isinstance(schema, dict) else {}


def _numeric(schema: Mapping[str, JsonValue]) -> bool:
    return _typed(schema, ("integer", "number")) is not None


def _typed(
    schema: Mapping[str, JsonValue], kinds: tuple[str, ...]
) -> Mapping[str, JsonValue] | None:
    """The schema, else its first ``anyOf`` or ``oneOf`` branch, whose
    ``type`` allows one of ``kinds``; None where none does.

    Args:
        schema (Mapping[str, JsonValue]): a param's schema.
        kinds (tuple[str, ...]): the JSON types sought.
    """
    branches = schema.get("anyOf", schema.get("oneOf"))
    for option in [schema, *(branches if isinstance(branches, list) else [])]:
        if not isinstance(option, Mapping):
            continue
        kind = option.get("type")
        if any(
            item in kinds
            for item in (kind if isinstance(kind, list) else [kind])
        ):
            return option
    return None


def _number_of(value: JsonValue) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, str) and value.isdigit():
        return int(value)
    return None


def _first(page: JsonValue, keys: frozenset[str]) -> int | None:
    for key, value in _scalars(page):
        if _norm(key) in keys and _number_of(value) is not None:
            return _number_of(value)
    return None


def _page_number(
    operation: OpenAPIOperation,
    arguments: Mapping[str, JsonValue],
    page: JsonValue,
    records: list[JsonValue] | None,
    query: list[OpenAPIBinding],
) -> NextPage | None:
    """The next page number, while the body's last page, or its page
    count, if any, has more: from the page the body says it is, else the
    argument, else the parameter's default, else its first page (0 when
    its minimum, or with none its default, is 0, else 1), from which a
    count is numbered."""
    binding = next((b for b in query if _norm(b.name) in PAGE_PARAMS), None)
    if binding is None:
        return None
    schema = _schema_of(operation, binding.key)
    minimum = _number_of(schema.get("minimum"))
    default = _number_of(schema.get("default"))
    zero = minimum == 0 if minimum is not None else default == 0
    origin = 0 if zero else 1
    current = _first(page, PAGE_KEYS)
    if current is None:
        current = _number_of(arguments.get(binding.key))
    if current is None:
        current = default
    if current is None:
        current = origin
    last = _first(page, LAST_PAGE_KEYS)
    total = _first(page, TOTAL_PAGE_KEYS)
    if last is None and total is not None:
        last = total - 1 + origin
    if last is not None and current + 1 > last:
        return None
    if last is None and records is None:
        return None
    return NextPage(arguments={**arguments, binding.key: current + 1})


def _offset(
    operation: OpenAPIOperation,
    arguments: Mapping[str, JsonValue],
    page: JsonValue,
    records: list[JsonValue] | None,
    query: list[OpenAPIBinding],
) -> NextPage | None:
    """The offset past this page's records, while fewer records than the
    page size asked for, or the body's total, do not say it was the last."""
    binding = next(
        (
            b
            for b in query
            if _norm(b.name) in OFFSET_PARAMS
            and _numeric(_schema_of(operation, b.key))
        ),
        None,
    )
    if binding is None or not records:
        return None
    current = _number_of(arguments.get(binding.key))
    if current is None:
        current = _number_of(_schema_of(operation, binding.key).get("default"))
    following = (current or 0) + len(records)
    size = next(
        (
            _number_of(arguments.get(b.key))
            for b in query
            if _norm(b.name) in SIZE_PARAMS
            and _number_of(arguments.get(b.key)) is not None
        ),
        None,
    )
    if size is not None and len(records) < size:
        return None
    total = _first(page, TOTAL_KEYS)
    if total is not None and following >= total:
        return None
    return NextPage(arguments={**arguments, binding.key: following})


def _start_after(
    operation: OpenAPIOperation,
    arguments: Mapping[str, JsonValue],
    page: JsonValue,
    records: list[JsonValue] | None,
    query: list[OpenAPIBinding],
) -> NextPage | None:
    """The last record's id, for a ``starting_after`` parameter."""
    binding = next(
        (b for b in query if _norm(b.name) in START_AFTER_PARAMS), None
    )
    if binding is None or not records or not isinstance(records[-1], dict):
        return None
    last = records[-1].get("id")
    if last is None or isinstance(last, (dict, list, bool)):
        return None
    if last == arguments.get(binding.key):
        return None
    return NextPage(arguments={**arguments, binding.key: last})
