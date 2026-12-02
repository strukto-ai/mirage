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

from mirage.core.openapi.request import request_of
from mirage.core.openapi.spec import build_source


def _operation(document, name):
    return next(
        op for op in build_source(document).operations if op.name == name
    )


def test_query_and_header_values_go_where_their_params_live(items):
    request = request_of(
        _operation(items, "list-items"),
        {"limit": 5, "X-Trace": "t1"},
    )
    assert request.path == "/items"
    assert request.query == (("limit", "5"),)
    assert request.headers == {"X-Trace": "t1"}
    assert (request.json_body, request.form) == (None, None)


def test_a_path_value_is_encoded_whole_and_body_keys_form_the_body(items):
    request = request_of(
        _operation(items, "replace-item"),
        {"id__path": "a/../b", "id": "x", "name": "n"},
    )
    assert request.path == "/items/a%2F..%2Fb"
    assert request.form == (("id", "x"), ("name", "n"))


def test_a_path_value_encodes_every_reserved_character_alike(items):
    request = request_of(
        _operation(items, "replace-item"), {"id__path": "it's (1)!*~"}
    )
    assert request.path == "/items/it%27s%20%281%29%21%2A~"


def test_a_json_body_is_sent_even_when_empty(items):
    request = request_of(_operation(items, "create-item"), {})
    assert request.json_body == {}


def test_a_whole_body_is_sent_as_given(items):
    request = request_of(
        _operation(items, "post-items-id-tags"),
        {"id": "i1", "body": ["a", "b"]},
    )
    assert (request.path, request.json_body) == ("/items/i1/tags", ["a", "b"])


def test_lists_repeat_bools_read_as_json_and_null_is_left_out(items):
    request = request_of(
        _operation(items, "list-items"),
        {"limit": [1, 2], "X-Trace": True},
    )
    assert request.query == (("limit", "1"), ("limit", "2"))
    assert request.headers == {"X-Trace": "true"}
    assert (
        request_of(_operation(items, "list-items"), {"limit": None}).query
        == ()
    )


@pytest.mark.parametrize(
    "arguments, reason",
    [
        ({"nope": 1}, "unknown argument 'nope'"),
        ({}, "missing 'id__path'"),
    ],
)
def test_an_unknown_key_or_a_missing_path_value_is_refused(
    items, arguments, reason
):
    with pytest.raises(ValueError) as caught:
        request_of(_operation(items, "replace-item"), arguments)
    assert str(caught.value) == reason


@pytest.mark.parametrize("value", ["..", ".", ""])
def test_a_path_value_that_names_no_segment_is_refused(items, value):
    with pytest.raises(ValueError) as caught:
        request_of(_operation(items, "replace-item"), {"id__path": value})
    assert str(caught.value) == f"'id__path' cannot be {value!r}"


STYLED = {
    "openapi": "3.0.0",
    "paths": {
        "/r/{ids}/{pair}": {
            "get": {
                "description": "s",
                "parameters": [
                    {"name": "ids", "in": "path", "required": True},
                    {"name": "pair", "in": "path", "required": True},
                    {"name": "tags", "in": "query"},
                    {"name": "filter", "in": "query"},
                    {"name": "symbols", "in": "query", "explode": False},
                    {"name": "created", "in": "query", "style": "deepObject"},
                    {
                        "name": "pipes",
                        "in": "query",
                        "style": "pipeDelimited",
                        "explode": False,
                    },
                    {"name": "X-Ids", "in": "header"},
                ],
            }
        }
    },
}


def test_each_param_is_written_in_its_style():
    op = build_source(STYLED).operations[0]
    request = request_of(
        op,
        {
            "ids": [1, 2],
            "pair": {"k": "v"},
            "tags": ["a", "b"],
            "filter": {"a": 1, "b": "x"},
            "symbols": ["USD", "GBP"],
            "created": {"gt": 5, "lt": 9},
            "pipes": ["x", "y"],
            "X-Ids": ["p", "q"],
        },
    )
    assert request.path == "/r/1%2C2/k%2Cv"
    assert request.query == (
        ("tags", "a"),
        ("tags", "b"),
        ("a", "1"),
        ("b", "x"),
        ("symbols", "USD,GBP"),
        ("created[gt]", "5"),
        ("created[lt]", "9"),
        ("pipes", "x|y"),
    )
    assert request.headers == {"X-Ids": "p,q"}


def test_an_empty_form_sends_no_body(items):
    request = request_of(_operation(items, "replace-item"), {"id__path": "a"})
    assert request.form is None


FORMED = {
    "openapi": "3.0.0",
    "paths": {
        "/f": {
            "post": {
                "description": "s",
                "requestBody": {
                    "content": {
                        "application/x-www-form-urlencoded": {
                            "schema": {
                                "type": "object",
                                "properties": {
                                    "tags": {},
                                    "meta": {},
                                    "spread": {},
                                },
                            },
                            "encoding": {
                                "meta": {
                                    "style": "deepObject",
                                    "explode": True,
                                }
                            },
                        }
                    }
                },
            },
            "patch": {
                "description": "s",
                "requestBody": {
                    "content": {
                        "application/json": {
                            "schema": {
                                "type": "object",
                                "properties": {"name": {}, "note": {}},
                            }
                        }
                    }
                },
            },
        }
    },
}


def test_form_fields_follow_their_encoding():
    op = build_source(FORMED).operations[0]
    request = request_of(
        op,
        {"tags": ["a", "b"], "meta": {"plan": "pro"}, "spread": {"k": "v"}},
    )
    assert request.form == (
        ("tags", "a"),
        ("tags", "b"),
        ("meta[plan]", "pro"),
        ("k", "v"),
    )


def test_an_explicit_null_stays_in_a_json_body():
    op = build_source(FORMED).operations[1]
    assert request_of(op, {"name": None}).json_body == {"name": None}


def test_names_an_object_inherits_in_javascript_are_names_like_any_other():
    document = {
        "openapi": "3.0.3",
        "paths": {
            "/x": {
                "post": {
                    "description": "s",
                    "parameters": [
                        {
                            "name": "toString",
                            "in": "query",
                            "schema": {"type": "string"},
                        }
                    ],
                    "requestBody": {
                        "content": {
                            "application/json": {
                                "schema": {
                                    "type": "object",
                                    "properties": {
                                        "constructor": {"type": "string"},
                                        "__proto__": {"type": "integer"},
                                    },
                                }
                            }
                        }
                    },
                }
            }
        },
    }
    op = _operation(document, "post-x")
    assert list(op.input_schema["properties"]) == [
        "toString",
        "constructor",
        "__proto__",
    ]
    left = request_of(op, {})
    assert (left.query, left.json_body) == ((), {})
    assert request_of(op, {"__proto__": 1}).json_body == {"__proto__": 1}
