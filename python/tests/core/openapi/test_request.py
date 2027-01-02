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

import copy
from typing import Any

import pytest

from mirage.core.openapi.request import request_of
from mirage.core.openapi.spec import build_source
from mirage.core.openapi.types import OpenAPIBinding, OpenAPIOperation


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


def test_a_number_is_spelled_as_javascript_spells_it(items):
    request = request_of(
        _operation(items, "list-items"), {"limit": [2.0, 1e-7, 1.5]}
    )
    assert [value for _, value in request.query] == ["2", "1e-7", "1.5"]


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


DEFAULTED = {
    "openapi": "3.1.0",
    "info": {"title": "d", "version": "1"},
    "paths": {
        "/prompts": {
            "get": {
                "operationId": "listPrompts",
                "description": "List prompts.",
                "parameters": [
                    {
                        "name": "limit",
                        "in": "query",
                        "required": True,
                        "schema": {"type": "integer", "default": 50},
                    }
                ],
            }
        }
    },
}


def test_a_required_key_with_a_default_left_out_is_sent_as_its_default():
    operation = _operation(DEFAULTED, "list-prompts")
    assert request_of(operation, {}).query == (("limit", "50"),)
    assert request_of(operation, {"limit": 5}).query == (("limit", "5"),)


def test_a_required_query_key_whose_default_is_null_is_still_missing():
    document = copy.deepcopy(DEFAULTED)
    [limit] = document["paths"]["/prompts"]["get"]["parameters"]
    limit["schema"] = {"type": ["integer", "null"], "default": None}
    operation = _operation(document, "list-prompts")
    for given in ({}, {"limit": None}):
        with pytest.raises(ValueError) as caught:
            request_of(operation, given)
        assert str(caught.value) == "missing 'limit'"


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
        (
            {"deep": ["a b", "c"]},
            (("deep%5B0%5D", "a%20b"), ("deep%5B1%5D", "c")),
        ),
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
                                    "lines": {},
                                    "spread": {},
                                    "csv": {},
                                },
                            },
                            "encoding": {
                                "meta": {
                                    "style": "deepObject",
                                    "explode": True,
                                },
                                "lines": {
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
            "lines": [{"price": "p_1", "quantity": 2}],
            "spread": {"k": "v"},
            "csv": ["a,b", "c"],
        },
    )
    assert request.form == (
        ("tags", "a%20b"),
        ("tags", "c"),
        ("meta%5Bplan%5D", "pro"),
        ("lines%5B0%5D%5Bprice%5D", "p_1"),
        ("lines%5B0%5D%5Bquantity%5D", "2"),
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


def _one(paths):
    return build_source({"openapi": "3.1.0", "paths": paths}).operations[0]


def test_an_undeclared_path_placeholder_becomes_a_required_string():
    op = _one({"/repos/{owner}/{repo}": {"get": {"summary": "s"}}})
    assert op.input_schema["required"] == ["owner", "repo"]
    assert op.input_schema["properties"]["owner"]["type"] == "string"
    request = request_of(op, {"owner": "a b", "repo": "r"})
    assert request.path == "/repos/a%20b/r"


def test_cookie_params_share_one_cookie_header_each_value_encoded():
    op = _one(
        {
            "/x": {
                "get": {
                    "summary": "s",
                    "parameters": [
                        {"name": "session", "in": "cookie", "schema": {}},
                        {
                            "name": "ids",
                            "in": "cookie",
                            "schema": {"type": "array"},
                        },
                    ],
                }
            }
        }
    )
    request = request_of(op, {"session": "a;b c", "ids": ["1", "2"]})
    assert request.headers == {"Cookie": "session=a%3Bb%20c; ids=1; ids=2"}


@pytest.mark.parametrize(
    "explode, cookie",
    [
        (True, "ids=1; ids=2; r=100; g=2%2C0"),
        (False, "ids=1,2; rgb=r,100,g,2%2C0"),
    ],
)
def test_a_cookie_list_or_object_follows_its_explode(explode, cookie):
    op = _one(
        {
            "/x": {
                "get": {
                    "summary": "s",
                    "parameters": [
                        {
                            "name": name,
                            "in": "cookie",
                            "explode": explode,
                            "schema": {"type": kind},
                        }
                        for name, kind in (("ids", "array"), ("rgb", "object"))
                    ],
                }
            }
        }
    )
    request = request_of(
        op, {"ids": ["1", "2"], "rgb": {"r": 100, "g": "2,0"}}
    )
    assert request.headers == {"Cookie": cookie}


def test_a_param_written_as_json_content_sends_json_text():
    content = {"application/json": {"schema": {"type": "object"}}}
    op = _one(
        {
            "/x/{f}": {
                "get": {
                    "summary": "s",
                    "parameters": [
                        {"name": "q", "in": "query", "content": content},
                        {"name": "f", "in": "path", "content": content},
                        {"name": "H", "in": "header", "content": content},
                    ],
                }
            }
        }
    )
    assert op.input_schema["properties"]["q"] == {"type": "object"}
    request = request_of(op, {"q": {"a": 1}, "f": {"b": "c"}, "H": [1]})
    assert request.query == (("q", "%7B%22a%22%3A1%7D"),)
    assert request.path == "/x/%7B%22b%22%3A%22c%22%7D"
    assert request.headers == {"H": "[1]"}


def test_a_param_written_as_text_content_takes_a_string():
    op = _one(
        {
            "/x": {
                "get": {
                    "summary": "s",
                    "parameters": [
                        {
                            "name": "q",
                            "in": "query",
                            "content": {"text/plain": {"schema": {}}},
                        }
                    ],
                }
            }
        }
    )
    assert op.input_schema["properties"]["q"] == {"type": "string"}
    assert request_of(op, {"q": "a b"}).query == (("q", "a%20b"),)


_UPLOAD = {
    "/upload": {
        "post": {
            "summary": "s",
            "requestBody": {
                "required": True,
                "content": {
                    "multipart/form-data": {
                        "schema": {
                            "type": "object",
                            "required": ["file"],
                            "properties": {
                                "file": {"type": "string", "format": "binary"},
                                "images": {
                                    "type": "array",
                                    "items": {
                                        "type": "string",
                                        "contentMediaType": "image/png",
                                    },
                                },
                                "scans": {
                                    "type": ["array", "null"],
                                    "items": {
                                        "type": "string",
                                        "contentMediaType": "image/jpeg",
                                    },
                                },
                                "title": {"type": "string"},
                                "tags": {
                                    "type": "array",
                                    "items": {"type": "string"},
                                },
                                "meta": {"type": "object"},
                            },
                        }
                    }
                },
            },
        }
    }
}


def test_a_multipart_body_sends_files_and_fields_as_parts():
    op = _one(_UPLOAD)
    assert {b.key: b.style for b in op.bindings} == {
        "file": "file",
        "images": "file",
        "scans": "file",
        "title": None,
        "tags": None,
        "meta": None,
    }
    request = request_of(
        op,
        {"file": "/a.txt", "title": "T", "tags": ["x", "y"], "meta": {"k": 1}},
        {
            "file": [("a.txt", b"A")],
            "images": [("p.png", b"P")],
            "scans": [("s.jpg", b"S")],
        },
    )
    assert request.parts is not None
    assert [
        (p.name, p.data, p.filename, p.content_type) for p in request.parts
    ] == [
        ("file", b"A", "a.txt", "application/octet-stream"),
        ("images", b"P", "p.png", "image/png"),
        ("scans", b"S", "s.jpg", "image/jpeg"),
        ("title", b"T", None, None),
        ("tags", b"x", None, None),
        ("tags", b"y", None, None),
        ("meta", b'{"k":1}', None, "application/json"),
    ]
    assert (request.json_body, request.form, request.raw) == (None, None, None)


def test_a_multipart_field_follows_its_encodings_style_as_in_a_form():
    properties = {
        "file": {"type": "string", "format": "binary"},
        "expand": {"type": "array", "items": {"type": "string"}},
        "link": {"type": "object"},
        "csv": {"type": "array"},
        "piped": {"type": "array"},
        "each": {"type": "array"},
    }
    deep = {"style": "deepObject", "explode": True}
    encoding = {
        "file": {"style": "form", "contentType": "image/png"},
        "expand": deep,
        "link": {**deep, "contentType": "application/json"},
        "csv": {"explode": False},
        "piped": {"style": "pipeDelimited", "explode": False},
        "each": {"explode": True},
    }
    schema = {"type": "object", "properties": properties}
    media = {"multipart/form-data": {"schema": schema, "encoding": encoding}}
    post = {"summary": "s", "requestBody": {"content": media}}
    request = request_of(
        _one({"/files": {"post": post}}),
        {
            "file": "/a.png",
            "expand": ["a b", "c"],
            "link": {"create": True},
            "csv": ["x", "y"],
            "piped": ["x", "y"],
            "each": ["x", "y"],
        },
        {"file": [("a.png", b"P")]},
    )
    assert [(p.name, p.data, p.content_type) for p in request.parts or ()] == [
        ("file", b"P", "image/png"),
        ("expand[0]", b"a b", None),
        ("expand[1]", b"c", None),
        ("link[create]", b"true", None),
        ("csv", b"x,y", None),
        ("piped", b"x|y", None),
        ("each", b"x", None),
        ("each", b"y", None),
    ]


def _raw(
    media: str, required: bool, schema: dict[str, Any]
) -> OpenAPIOperation:
    body = {
        "content": {media: {"schema": schema}},
        "required": required,
        "description": "What to store.",
    }
    return _one({"/blob": {"put": {"summary": "s", "requestBody": body}}})


@pytest.mark.parametrize(
    "media, sent",
    [
        ("image/*", "application/octet-stream"),
        ("application/pdf", "application/pdf"),
    ],
)
def test_a_body_of_bytes_takes_a_file_or_standard_input(media, sent):
    op = _raw(media, False, {"type": "string", "format": "binary"})
    binding = OpenAPIBinding("body", "body_whole", "body", "file")
    assert (op.body, op.bindings) == (media, (binding,))
    note = f"What to store. Sent as {sent}. (a workspace file)"
    assert op.input_schema == {
        "type": "object",
        "properties": {"body": {"type": "string", "description": note}},
    }
    files = {"body": [("a.png", b"PNG")]}
    assert request_of(op, {"body": "/a.png"}, files).raw == b"PNG"
    assert request_of(op, {}, stdin=b"PNG").raw == b"PNG"
    assert request_of(op, {}).raw is None


@pytest.mark.parametrize(
    "media",
    [
        "text/csv",
        "application/xml",
        "application/rss+xml; charset=utf-8",
        "application/yaml",
    ],
)
def test_a_body_of_text_takes_its_text(media):
    op = _raw(media, True, {"type": "object", "properties": {"a": {}}})
    binding = OpenAPIBinding("body", "body_whole", "body")
    assert (op.body, op.bindings) == (media, (binding,))
    note = f"What to store. Sent as {media}."
    assert op.input_schema["properties"] == {
        "body": {"type": "string", "description": note}
    }
    assert request_of(op, {"body": "é,1"}).raw == "é,1".encode()
    assert request_of(op, {}, stdin=b"a,1").raw == b"a,1"
    for given in ({}, {"body": None}):
        with pytest.raises(ValueError, match="missing 'body'"):
            request_of(op, given)


def test_json_is_preferred_over_multipart_and_multipart_over_raw():
    body = {
        "content": {
            "text/plain": {},
            "multipart/form-data": {
                "schema": {"type": "object", "properties": {"a": {}}}
            },
            "application/json": {"schema": {"type": "object"}},
        }
    }
    paths = {"/x": {"post": {"summary": "s", "requestBody": body}}}
    assert _one(paths).body == "application/json"
    del body["content"]["application/json"]
    assert _one(paths).body == "multipart/form-data"
    del body["content"]["multipart/form-data"]
    assert _one(paths).body == "text/plain"
