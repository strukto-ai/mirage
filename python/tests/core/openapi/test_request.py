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


@pytest.mark.parametrize("value", ["a\nb", "a\rb", "a\x00b", ["ok", "a\nb"]])
def test_a_header_value_holding_a_line_break_or_nul_is_refused(items, value):
    with pytest.raises(ValueError) as caught:
        request_of(_operation(items, "list-items"), {"X-Trace": value})
    assert str(caught.value) == "'X-Trace' cannot hold a line break or NUL"


@pytest.mark.parametrize("value", ["", " a ", "a\tb"])
def test_any_other_header_value_is_sent_as_it_is(items, value):
    request = request_of(_operation(items, "list-items"), {"X-Trace": value})
    assert request.headers == {"X-Trace": value}


REQUIRED = {
    "openapi": "3.0.0",
    "paths": {
        "/r/{id}": {
            "parameters": [{"name": "id", "in": "path", "required": True}],
            "post": {
                "description": "s",
                "parameters": [
                    {"name": "q", "in": "query", "required": True},
                    {"name": "X-H", "in": "header", "required": True},
                    {"name": "opt", "in": "query"},
                ],
                "requestBody": {
                    "required": True,
                    "content": {
                        "application/json": {
                            "schema": {
                                "type": "object",
                                "required": ["name"],
                                "properties": {"name": {}, "note": {}},
                            }
                        }
                    },
                },
            },
            "put": {
                "description": "s",
                "requestBody": {
                    "content": {
                        "application/json": {
                            "schema": {
                                "type": "object",
                                "required": ["name"],
                                "properties": {"name": {}},
                            }
                        }
                    },
                },
            },
        }
    },
}
GIVEN = {"id": "1", "q": "x", "X-H": "h", "name": "n"}


@pytest.mark.parametrize(
    "arguments, key",
    [
        ({k: v for k, v in GIVEN.items() if k != "q"}, "q"),
        ({k: v for k, v in GIVEN.items() if k != "X-H"}, "X-H"),
        ({k: v for k, v in GIVEN.items() if k != "name"}, "name"),
        ({**GIVEN, "q": None}, "q"),
        ({**GIVEN, "X-H": None}, "X-H"),
        ({**GIVEN, "id": None}, "id"),
        ({**GIVEN, "q": None, "id": ".."}, "q"),
    ],
)
def test_a_required_key_missing_or_null_outside_the_body_is_refused(
    arguments, key
):
    with pytest.raises(ValueError) as caught:
        request_of(_operation(REQUIRED, "post-r-id"), arguments)
    assert str(caught.value) == f"missing {key!r}"


def test_a_required_key_is_checked_after_unknown_keys():
    with pytest.raises(ValueError) as caught:
        request_of(_operation(REQUIRED, "post-r-id"), {"nope": 1})
    assert str(caught.value) == "unknown argument 'nope'"


def test_a_null_body_property_counts_as_given_and_is_sent():
    request = request_of(
        _operation(REQUIRED, "post-r-id"), {**GIVEN, "name": None}
    )
    assert request.json_body == {"name": None}


def test_a_null_form_field_is_missing_since_a_form_leaves_it_out():
    document = {
        "openapi": "3.0.0",
        "paths": {
            "/f": {
                "post": {
                    "description": "s",
                    "requestBody": {
                        "required": True,
                        "content": {
                            "application/x-www-form-urlencoded": {
                                "schema": {
                                    "type": "object",
                                    "required": ["a"],
                                    "properties": {"a": {}},
                                }
                            }
                        },
                    },
                }
            }
        },
    }
    with pytest.raises(ValueError) as caught:
        request_of(_operation(document, "post-f"), {"a": None})
    assert str(caught.value) == "missing 'a'"


def test_a_property_of_an_optional_body_is_not_required_and_sent_empty():
    request = request_of(_operation(REQUIRED, "put-r-id"), {"id": "1"})
    assert (request.json_body, request.has_body) == ({}, True)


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
        ("created%5Bgt%5D", "5"),
        ("created%5Blt%5D", "9"),
        ("pipes", "x%7Cy"),
    )
    assert request.headers == {"X-Ids": "p,q"}


QUERIED = {
    "openapi": "3.0.0",
    "paths": {
        "/q": {
            "get": {
                "description": "s",
                "parameters": [
                    {"name": "v", "in": "query"},
                    {"name": "csv", "in": "query", "explode": False},
                    {
                        "name": "sp",
                        "in": "query",
                        "style": "spaceDelimited",
                        "explode": False,
                    },
                    {
                        "name": "pp",
                        "in": "query",
                        "style": "pipeDelimited",
                        "explode": False,
                    },
                    {"name": "deep", "in": "query", "style": "deepObject"},
                    {"name": "obj", "in": "query", "explode": False},
                ],
            }
        }
    },
}
ASCII = "".join(chr(code) for code in range(0x20, 0x7F))


@pytest.mark.parametrize(
    "arguments, query",
    [
        (
            {"v": ASCII},
            (
                (
                    "v",
                    "%20%21%22%23%24%25%26%27%28%29%2A%2B%2C-"
                    ".%2F0123456789%3A%3B%3C%3D%3E%3F%40ABCDE"
                    "FGHIJKLMNOPQRSTUVWXYZ%5B%5C%5D%5E_%60abcdefghij"
                    "klmnopqrstuvwxyz%7B%7C%7D~",
                ),
            ),
        ),
        ({"csv": ["a,b", "c"]}, (("csv", "a%2Cb,c"),)),
        ({"v": ["a,b", "c"]}, (("v", "a%2Cb"), ("v", "c"))),
        ({"sp": ["a b", "c"]}, (("sp", "a%20b%20c"),)),
        ({"pp": ["a|b", "c"]}, (("pp", "a%7Cb%7Cc"),)),
        ({"deep": {"a": "x y"}}, (("deep%5Ba%5D", "x%20y"),)),
        ({"v": "\u00e9"}, (("v", "%C3%A9"),)),
        ({"obj": {"k": "a,b"}}, (("obj", "k,a%2Cb"),)),
    ],
)
def test_a_query_is_encoded_item_by_item_then_joined(arguments, query):
    op = build_source(QUERIED).operations[0]
    assert request_of(op, arguments).query == query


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
                                    "csv": {},
                                },
                            },
                            "encoding": {
                                "meta": {
                                    "style": "deepObject",
                                    "explode": True,
                                },
                                "csv": {"style": "form", "explode": False},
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
        {
            "tags": ["a b", "c"],
            "meta": {"plan": "pro"},
            "spread": {"k": "v"},
            "csv": ["a,b", "c"],
        },
    )
    assert request.form == (
        ("tags", "a%20b"),
        ("tags", "c"),
        ("meta%5Bplan%5D", "pro"),
        ("k", "v"),
        ("csv", "a%2Cb,c"),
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
