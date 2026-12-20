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

import pytest

from mirage.core.openapi.paginate import (
    NextPage,
    arguments_at,
    next_page,
    records_of,
)
from mirage.core.openapi.spec import build_source


def _list(*params):
    """A GET whose query takes ``params``, each a name or (name, schema)."""
    parameters = [
        {
            "name": param if isinstance(param, str) else param[0],
            "in": "query",
            "schema": {} if isinstance(param, str) else param[1],
        }
        for param in params
    ]
    document = {
        "openapi": "3.1.0",
        "paths": {"/x": {"get": {"summary": "s", "parameters": parameters}}},
    }
    return build_source(document).operations[0]


INT = {"type": "integer"}


def test_a_link_header_next_is_followed_whatever_the_body_says():
    op = _list("cursor")
    headers = {
        "link": '<https://a.example/x?page=1>; rel="prev", '
        '<https://a.example/x?page=3>; rel="next"'
    }
    assert next_page(op, {}, {"has_more": False}, headers) == NextPage(
        url="https://a.example/x?page=3"
    )


def test_a_link_header_without_next_or_with_no_results_ends():
    op = _list("cursor")
    assert next_page(op, {}, [1], {"link": '</x?p=1>; rel="prev"'}) is None
    sentry = (
        '</x?cursor=0:100:0>; rel="next"; results="false"; cursor="0:100:0"'
    )
    assert next_page(op, {}, [1], {"link": sentry}) is None


@pytest.mark.parametrize(
    "page, url",
    [
        (
            {"data": [1], "next": "https://a.example/x?p=2"},
            "https://a.example/x?p=2",
        ),
        ({"data": [1], "links": {"next": "/x?p=2"}}, "/x?p=2"),
        ({"value": [1], "@odata.nextLink": "/x?$skip=2"}, "/x?$skip=2"),
        ({"items": [1], "next": {"href": "/x?p=2"}}, "/x?p=2"),
        ({"data": [1], "next": "?page=2"}, "?page=2"),
        ({"data": [1], "next": "./page2"}, "./page2"),
        ({"data": [1], "next": "../page2"}, "../page2"),
    ],
)
def test_a_next_page_url_in_the_body_is_followed(page, url):
    assert next_page(_list(), {}, page, {}) == NextPage(url=url)


@pytest.mark.parametrize(
    "params, page, key, value",
    [
        (("cursor",), {"data": [1], "next_cursor": "c2"}, "cursor", "c2"),
        (
            ("pageToken",),
            {"items": [1], "nextPageToken": "t"},
            "pageToken",
            "t",
        ),
        (
            ("page[cursor]", "page[limit]"),
            {"data": [1], "meta": {"page": {"after": "a2"}}},
            "page[cursor]",
            "a2",
        ),
        (("cursor",), {"data": [1], "next": "opaque"}, "cursor", "opaque"),
        ((("page", INT),), {"data": [1], "next_page": 4}, "page", 4),
        (
            ("cursor",),
            {"data": [1], "cursor": "c1", "next_cursor": "c2"},
            "cursor",
            "c2",
        ),
    ],
)
def test_a_next_value_in_the_body_feeds_the_param_it_names(
    params, page, key, value
):
    op = _list(*params)
    assert next_page(op, {"x": 1}, page, {}) == NextPage(
        arguments={"x": 1, key: value}
    )


def test_a_followed_url_moves_the_arguments_it_carries():
    op = _list(("offset", INT), ("limit", INT), "q")
    assert arguments_at(
        op, {"offset": 0, "limit": 2, "q": "a"}, "https://h/x?offset=2&q=b&z=1"
    ) == {"offset": 2, "limit": 2, "q": "b"}


def test_a_followed_url_moves_lists_and_json_as_requests_write_them():
    ints = {"type": "array", "items": {"type": "integer"}}
    texts = {"type": ["array", "null"], "items": {"type": "string"}}
    flag = {"application/json": {"schema": {"type": "boolean"}}}
    parameters = [
        {"name": "ids", "in": "query", "schema": ints},
        {"name": "tags", "in": "query", "explode": False, "schema": texts},
        {"name": "f", "in": "query", "content": flag},
        {"name": "o", "in": "query", "schema": {"type": "object"}},
    ]
    document = {
        "openapi": "3.1.0",
        "paths": {"/x": {"get": {"summary": "s", "parameters": parameters}}},
    }
    op = build_source(document).operations[0]
    before = {"ids": [1], "tags": ["old"], "f": True, "o": {"a": "1"}}
    url = "https://h/x?ids=3&ids=4&tags=a%2Cb,c&f=false&o=z"
    assert arguments_at(op, before, url) == {
        "ids": [3, 4],
        "tags": ["a,b", "c"],
        "f": False,
        "o": {"a": "1"},
    }


def test_a_followed_url_reads_a_list_written_as_a_branch_as_a_list():
    ints = {"type": "array", "items": {"type": "integer"}}
    one_or_many = [
        {"type": "string"},
        {"type": "array", "items": {"type": "string"}},
    ]
    parameters = [
        {
            "name": "ids",
            "in": "query",
            "schema": {"anyOf": [ints, {"type": "null"}]},
        },
        {"name": "tags", "in": "query", "schema": {"oneOf": one_or_many}},
        {
            "name": "o",
            "in": "query",
            "schema": {"anyOf": [{"type": "object"}, {"type": "null"}]},
        },
    ]
    document = {
        "openapi": "3.1.0",
        "paths": {"/x": {"get": {"summary": "s", "parameters": parameters}}},
    }
    op = build_source(document).operations[0]
    before = {"ids": [1], "tags": "old", "o": {"a": "1"}}
    url = "https://h/x?ids=3&ids=4&tags=a&tags=b&o=z"
    assert arguments_at(op, before, url) == {
        "ids": [3, 4],
        "tags": ["a", "b"],
        "o": {"a": "1"},
    }


def test_a_followed_url_carries_a_json_null():
    flag = {"application/json": {"schema": {"type": ["boolean", "null"]}}}
    parameters = [{"name": "f", "in": "query", "content": flag}]
    document = {
        "openapi": "3.1.0",
        "paths": {"/x": {"get": {"summary": "s", "parameters": parameters}}},
    }
    op = build_source(document).operations[0]
    assert arguments_at(op, {"f": True}, "https://h/x?f=null") == {"f": None}


def test_a_zero_default_with_no_minimum_numbers_pages_from_zero():
    op = _list(("page", {"type": "integer", "default": 0}))
    assert (
        next_page(op, {}, {"items": [1], "page": 1, "total_pages": 2}, {})
        is None
    )


def test_a_page_count_is_numbered_from_the_first_page_not_the_default():
    op = _list(("page", {"type": "integer", "minimum": 1, "default": 2}))
    body = {"items": [1], "page": 2, "total_pages": 2}
    assert next_page(op, {}, body, {}) is None
    assert next_page(op, {}, {**body, "page": 1}, {}) == NextPage(
        arguments={"page": 2}
    )


def test_a_null_or_repeated_cursor_ends():
    op = _list("cursor", ("page", INT))
    assert next_page(op, {}, {"data": [1], "next_cursor": None}, {}) is None
    assert (
        next_page(op, {"cursor": "c"}, {"data": [1], "next_cursor": "c"}, {})
        is None
    )


def test_an_empty_page_or_has_more_false_ends():
    op = _list("cursor")
    assert next_page(op, {}, {"data": [], "next_cursor": "c"}, {}) is None
    assert (
        next_page(
            op, {}, {"data": [1], "has_more": False, "next_cursor": "c"}, {}
        )
        is None
    )


def test_a_page_number_steps_until_the_page_count():
    op = _list(("page", INT), ("limit", INT))
    meta = {"page": 1, "limit": 2, "totalItems": 5, "totalPages": 3}
    assert next_page(op, {"limit": 2}, {"data": [1, 2], "meta": meta}, {}) == (
        NextPage(arguments={"limit": 2, "page": 2})
    )
    last = {**meta, "page": 3}
    assert next_page(op, {"page": 3}, {"data": [5], "meta": last}, {}) is None


def test_a_zero_based_page_number_stops_one_earlier():
    op = _list(("page", {"type": "integer", "minimum": 0}))
    page = {"items": [1], "totalPages": 2}
    assert next_page(op, {}, page, {}) == NextPage(arguments={"page": 1})
    assert next_page(op, {"page": 1}, page, {}) is None


def test_a_last_page_is_the_final_page_number_not_a_count():
    op = _list(("page", {"type": "integer", "minimum": 0}))
    page = {"items": [1], "last_page": 2}
    assert next_page(op, {"page": 1}, page, {}) == NextPage(
        arguments={"page": 2}
    )
    assert next_page(op, {"page": 2}, page, {}) is None
    one_based = _list(("page", INT))
    assert next_page(one_based, {"page": 2}, {"last_page": 3}, {}) == NextPage(
        arguments={"page": 3}
    )
    assert next_page(one_based, {"page": 3}, {"last_page": 3}, {}) is None


def test_an_offset_advances_by_the_records_until_a_short_page():
    op = _list(("offset", INT), ("limit", INT))
    assert next_page(op, {"limit": 2}, [{"id": 1}, {"id": 2}], {}) == NextPage(
        arguments={"limit": 2, "offset": 2}
    )
    assert next_page(op, {"limit": 2, "offset": 2}, [{"id": 3}], {}) is None
    total = {"results": [1, 2], "total": 4}
    assert next_page(op, {"offset": 2}, total, {}) is None


def test_a_date_named_start_is_not_an_offset():
    op = _list(("start", {"type": "string", "format": "date-time"}))
    assert next_page(op, {}, [{"id": 1}], {}) is None


def test_starting_after_takes_the_last_records_id():
    op = _list("starting_after", ("limit", INT))
    page = {"objects": [{"id": "a"}, {"id": "b"}]}
    assert next_page(op, {}, page, {}) == NextPage(
        arguments={"starting_after": "b"}
    )
    assert next_page(op, {"starting_after": "b"}, page, {}) is None


def test_nothing_that_names_a_next_page_ends():
    assert next_page(_list("q"), {}, {"data": [1, 2]}, {}) is None
    assert next_page(_list(("page", INT)), {}, {"ok": True}, {}) is None


@pytest.mark.parametrize(
    "page, records",
    [
        ([1, 2], [1, 2]),
        ({"data": [1], "meta": {"tags": ["x"]}}, [1]),
        ({"result": {"items": [3]}}, [3]),
        ({"rows_x": [4], "links": []}, [4]),
        ({"a": [1], "b": [2]}, None),
        ("text", None),
    ],
)
def test_a_pages_records_are_its_record_list(page, records):
    assert records_of(page) == records
