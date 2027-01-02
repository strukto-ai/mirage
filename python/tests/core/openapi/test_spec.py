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
from collections.abc import Callable
from typing import Any

import pytest

from mirage.core.openapi.constants import (
    MAX_INLINE_NODES,
    MAX_OPERATIONS,
    MAX_SCHEMA_DEPTH,
    MAX_SCHEMA_NODES,
    MAX_SPEC_NODES,
    NODE_CHARS,
)
from mirage.core.openapi.errors import (
    OpenAPISelectionError,
    OpenAPISpecError,
)
from mirage.core.openapi.request import request_of
from mirage.core.openapi.spec import build_source, command_name, load_document
from mirage.core.openapi.types import OpenAPIBinding
from mirage.io.constants import ITEM_BYTES
from mirage.io.memory import MemoryBudget, run_with_memory


def _operation(document: dict[str, Any], name: str):
    return next(
        op for op in build_source(document).operations if op.name == name
    )


_REFUSED = "operations that cannot become commands: "


def _problems(document: dict[str, Any], **selection: Any) -> str:
    with pytest.raises(OpenAPISpecError) as caught:
        build_source(document, unsupported="refuse", **selection)
    message = str(caught.value)
    assert message.startswith(_REFUSED)
    return message[len(_REFUSED) :]


def test_every_operation_becomes_a_command_in_document_order(items):
    source = build_source(items)
    assert source.title == "Items"
    assert [op.name for op in source.operations] == [
        "list-items",
        "create-item",
        "replace-item",
        "post-items-id-tags",
    ]


@pytest.mark.parametrize(
    "responses",
    [
        {"200": {"$ref": "https://elsewhere.test/response"}},
        {"200": {"$ref": "#/components/responses/missing"}},
        {"200": {"content": {"text/plain": {"schema": {"type": "string"}}}}},
        {
            "200": {
                "content": {"application/json": {"schema": {"type": "object"}}}
            },
            "204": {},
        },
    ],
)
def test_unsupported_response_keeps_the_command_without_a_schema(
    items: dict[str, Any], responses: dict[str, Any]
) -> None:
    items["paths"]["/items"]["get"]["responses"] = responses
    assert _operation(items, "list-items").output_schema is None


def test_invalid_response_array_indices_keep_the_command(items):
    items["servers"] = []
    for ref in (
        "#/servers/²",
        "#/servers/" + "9" * 5000,
        "#/paths/~1items~1%7Bid%7D/parameters/00/schema",
    ):
        media = {"schema": {"$ref": ref}}
        items["paths"]["/items"]["get"]["responses"] = {
            "200": {"content": {"application/json": media}}
        }
        assert _operation(items, "list-items").output_schema is None


def test_the_summary_leads_and_the_description_follows(items):
    assert _operation(items, "create-item").description == (
        "Create an item.\nStores it."
    )
    assert _operation(items, "replace-item").description == "Replace an item."


def test_params_flatten_with_their_descriptions_minus_reserved_headers(items):
    op = _operation(items, "list-items")
    assert (op.method, op.path, op.body) == ("GET", "/items", None)
    assert op.input_schema == {
        "type": "object",
        "properties": {
            "limit": {"type": "integer", "description": "How many."},
            "X-Trace": {"type": "string", "description": "A trace id."},
        },
    }
    assert op.bindings == (
        OpenAPIBinding("limit", "query", "limit", "form", True),
        OpenAPIBinding("X-Trace", "header", "X-Trace", "simple", False),
    )


def test_only_openapi_30_schema_keywords_are_converted(items):
    bound = {"type": "number", "maximum": 3, "exclusiveMaximum": False}
    field = {
        "type": "object",
        "properties": {"nullable": {"oneOf": [bound]}},
        "additionalProperties": {"not": bound},
        "example": bound,
    }
    items["components"]["schemas"]["Item"]["properties"]["data"] = field
    query = items["paths"]["/items"]["get"]["parameters"][0]["schema"]
    query["nullable"] = True
    inputs = _operation(items, "list-items").input_schema["properties"]
    assert inputs["limit"]["type"] == ["integer", "null"]
    props = _operation(items, "create-item").input_schema["properties"]
    inclusive = {"type": "number", "maximum": 3}
    assert props["data"]["properties"]["nullable"]["oneOf"] == [inclusive]
    assert props["data"]["additionalProperties"] == {"not": inclusive}
    assert props["data"]["example"] == bound
    assert bound["exclusiveMaximum"] is False
    items["openapi"] = "3.1.0"
    assert (
        _operation(items, "create-item").input_schema["properties"]["data"]
        == field
    )


def test_a_type_that_contains_itself_is_kept_under_defs(items):
    op = _operation(items, "create-item")
    assert op.body == "application/json"
    item = {
        "type": "object",
        "properties": {
            "name": {"type": "string", "description": "Its name."},
            "parent": {"$ref": "#/$defs/Item"},
        },
        "required": ["name"],
    }
    assert op.input_schema == {**item, "$defs": {"Item": item}}
    assert op.bindings == (
        OpenAPIBinding("name", "body", "name"),
        OpenAPIBinding("parent", "body", "parent"),
    )


def test_a_param_a_body_property_shares_is_spelled_with_its_location(items):
    op = _operation(items, "replace-item")
    assert op.body == "application/x-www-form-urlencoded"
    assert list(op.input_schema["properties"]) == ["id__path", "id", "name"]
    assert op.input_schema["required"] == ["id__path"]
    assert op.bindings == (
        OpenAPIBinding("id__path", "path", "id", "simple", False),
        OpenAPIBinding("id", "body", "id", "form", True),
        OpenAPIBinding("name", "body", "name", "form", True),
    )


def test_a_json_media_type_is_kept_as_the_spec_writes_it(items):
    body = items["paths"]["/items"]["post"]["requestBody"]
    body["content"] = {
        "application/vnd.api+json; charset=utf-8": body["content"][
            "application/json"
        ]
    }
    assert _operation(items, "create-item").body == (
        "application/vnd.api+json; charset=utf-8"
    )


def test_a_referenced_path_item_is_read(items):
    items["components"]["pathItems"] = {
        "Health": {
            "get": {"operationId": "getHealth", "description": "Check."}
        }
    }
    items["paths"]["/health"] = {"$ref": "#/components/pathItems/Health"}
    op = _operation(items, "get-health")
    assert (op.method, op.path) == ("GET", "/health")


def test_a_path_item_reference_chain_is_followed(items):
    items["components"]["pathItems"] = {
        "Health": {"$ref": "#/components/pathItems/Check"},
        "Check": {
            "get": {"operationId": "getHealth", "description": "Check."}
        },
    }
    items["paths"]["/health"] = {"$ref": "#/components/pathItems/Health"}
    assert _operation(items, "get-health").path == "/health"


def test_a_path_whose_reference_refers_back_to_itself_is_skipped(items):
    items["components"]["pathItems"] = {
        "A": {"$ref": "#/components/pathItems/B"},
        "B": {"$ref": "#/components/pathItems/A"},
    }
    items["paths"]["/loop"] = {"$ref": "#/components/pathItems/A"}
    assert len(build_source(items).operations) == 4
    assert _problems(items) == (
        "/loop ($ref '#/components/pathItems/A' refers back to itself)"
    )


def test_a_non_object_body_goes_under_body(items):
    op = _operation(items, "post-items-id-tags")
    assert op.input_schema["properties"]["body"] == {
        "type": "array",
        "items": {"type": "string"},
    }
    assert op.bindings[-1] == OpenAPIBinding("body", "body_whole", "body")


def test_a_one_of_body_goes_under_body(items):
    items["paths"]["/items"]["post"]["requestBody"]["content"][
        "application/json"
    ]["schema"] = {"oneOf": [{"type": "string"}, {"type": "integer"}]}
    op = _operation(items, "create-item")
    assert op.bindings == (OpenAPIBinding("body", "body_whole", "body"),)
    assert op.input_schema["required"] == ["body"]


def test_a_summary_alone_describes_the_command(items):
    get = items["paths"]["/items"]["get"]
    get.pop("description", None)
    get["summary"] = "List them."
    assert _operation(items, "list-items").description == "List them."


def test_an_undescribed_operation_reads_its_method_and_path(items):
    items["paths"]["/items"]["get"].pop("description", None)
    items["paths"]["/items/{id}"]["put"]["description"] = "  "
    assert _operation(items, "list-items").description == "GET /items"
    assert _operation(items, "replace-item").description == "PUT /items/{id}"


def test_each_skipped_operation_is_logged_with_its_reason(items, caplog):
    items["paths"]["/items"]["get"]["servers"] = [
        {"url": "https://other.example"}
    ]
    with caplog.at_level(logging.DEBUG, logger="mirage.core.openapi.spec"):
        assert len(build_source(items).operations) == 3
    assert caplog.messages == [
        "skipping operation 'list-items': names its own servers"
    ]


def test_an_operation_the_cli_cannot_send_is_skipped_in_spec_order(items):
    items["paths"]["/items"]["post"]["requestBody"]["content"] = {
        "multipart/form-data": {"schema": {"type": "object"}}
    }
    items["paths"]["/items"]["get"]["parameters"].append(
        {"name": "a session", "in": "cookie", "schema": {}}
    )
    # list before create is spec order, not alphabetical.
    assert _problems(items) == (
        "list-items (cookie parameter 'a session' is not a cookie name), "
        "create-item (multipart body that is not an object of named fields)"
    )


@pytest.mark.parametrize(
    "selection",
    [
        {"operations": ["replaceItem"]},
        {"operations": ["replace-item"]},
        {"operations": ["listItems", "replaceItem"]},
        {"tags": ["admin"], "operations": ["replaceItem"]},
    ],
)
def test_a_skipped_operation_named_in_operations_is_refused(items, selection):
    items["paths"]["/items/{id}"]["parameters"][0]["style"] = "matrix"
    with pytest.raises(OpenAPISpecError) as caught:
        build_source(items, **selection)
    assert str(caught.value) == (
        "operation 'replace-item' cannot become a command: parameter 'id' "
        "in path uses style 'matrix'"
    )


def test_a_skipped_operation_reached_by_tag_beside_a_named_one_is_skipped(
    items,
):
    items["paths"]["/items/{id}"]["parameters"][0]["style"] = "matrix"
    source = build_source(items, tags=["admin"], operations=["listItems"])
    assert [op.name for op in source.operations] == ["list-items"]


def test_every_skipped_operation_is_named_when_none_is_left():
    get = {"servers": [{"url": "https://other.example"}]}
    paths = {"/a": {"get": get}, "/b": {"trace": {}}}
    with pytest.raises(OpenAPISpecError) as caught:
        build_source({"openapi": "3.0.0", "paths": paths})
    assert str(caught.value) == (
        "no selected operation can become a command: get-a (names its own "
        "servers), trace-b (TRACE method)"
    )


def test_servers_are_checked_before_refs(items):
    items["paths"]["/b"] = {
        "get": {
            "servers": [{"url": "https://other.example"}],
            "parameters": [{"$ref": "#/components/parameters/Nope"}],
        }
    }
    assert _problems(items) == "get-b (names its own servers)"


@pytest.mark.parametrize(
    "document, reason",
    [
        (
            {"swagger": "1.2", "paths": {}},
            "not an OpenAPI 3 or Swagger 2.0 document",
        ),
        ({"paths": {}}, "not an OpenAPI 3 or Swagger 2.0 document"),
        ({"openapi": "3.1.0", "paths": {}}, "no operations selected"),
        ({"swagger": "2.0", "paths": {}}, "no operations selected"),
    ],
)
def test_a_document_of_another_kind_or_with_nothing_is_refused(
    document, reason
):
    with pytest.raises(OpenAPISpecError) as caught:
        build_source(document)
    assert str(caught.value) == reason


def test_a_path_that_could_leave_the_base_url_is_skipped(items):
    items["paths"]["@evil.example/x"] = {"get": {"description": "Steal."}}
    assert len(build_source(items).operations) == 4
    assert _problems(items) == (
        "get-evil-example-x (path '@evil.example/x' does not start with /)"
    )


@pytest.mark.parametrize(
    "ref, title",
    [
        ("https://elsewhere.example/types.json#/Gone", "Gone"),
        ("#/components/schemas/Gone", "Gone"),
        ("#/components/schemas/Gone%20away", "Gone away"),
    ],
)
def test_a_type_the_document_does_not_hold_is_given_by_its_name(
    items, ref, title
):
    items["components"]["schemas"]["Item"]["properties"]["parent"] = {
        "$ref": ref,
        "description": "What holds it.",
    }
    op = _operation(items, "create-item")
    assert op.input_schema["properties"]["parent"] == {
        "title": title,
        "description": "What holds it.",
    }


@pytest.mark.parametrize(
    "broken, problem",
    [
        (
            {"parameters": [{"$ref": "#/components/parameters/Gone"}]},
            "$ref '#/components/parameters/Gone' points at nothing",
        ),
        (
            {"requestBody": {"$ref": "#/components/requestBodies/Gone"}},
            "$ref '#/components/requestBodies/Gone' points at nothing",
        ),
        (
            {"parameters": [{"$ref": "#/info/title"}]},
            "$ref '#/info/title' is not a mapping",
        ),
    ],
)
def test_only_the_operation_with_a_broken_reference_is_skipped(
    items, broken, problem
):
    items["paths"]["/b"] = {"post": broken}
    assert len(build_source(items).operations) == 4
    assert _problems(items) == f"post-b ({problem})"


def test_tags_and_operations_select_their_union(items):
    source = build_source(items, tags=["admin"], operations=["listItems"])
    assert [op.name for op in source.operations] == [
        "list-items",
        "replace-item",
    ]


def test_an_operation_is_named_by_id_or_command(items):
    source = build_source(items, operations=["create-item"])
    assert [op.name for op in source.operations] == ["create-item"]


def test_selection_checks_only_what_it_selects(items):
    del items["paths"]["/items"]["get"]["description"]
    assert [
        op.name for op in build_source(items, tags=["admin"]).operations
    ] == ["replace-item"]


def test_an_unknown_operation_is_refused(items):
    with pytest.raises(OpenAPISpecError) as caught:
        build_source(items, operations=["nope"])
    assert str(caught.value) == "no operation named 'nope'"


def _too_many(tags: Callable[[int], list[str]]) -> OpenAPISelectionError:
    """What refuses a document of one operation past the limit."""
    paths = {
        f"/r{i}": {"get": {"description": "s", "tags": tags(i)}}
        for i in range(MAX_OPERATIONS + 1)
    }
    with pytest.raises(OpenAPISelectionError) as caught:
        build_source({"openapi": "3.0.0", "paths": paths})
    return caught.value


def test_more_than_the_limit_is_refused_with_the_tags_there_are():
    refused = (
        f"more than {MAX_OPERATIONS} operations selected; narrow them with "
        "tags or operations"
    )
    assert str(_too_many(lambda i: [])) == refused
    few = _too_many(lambda i: ["common" if i else "rare", "all", "all"])
    assert str(few) == f"{refused}. Tags: all (1025), common (1024), rare (1)"
    many = _too_many(lambda i: [f"t{i % 12}"])
    assert re.search(r"Tags: t0 \(86\), .*, t9 \(85\) and 2 more$", str(many))
    assert list(many.tags.items())[-1] == ("t11", 85)


@pytest.mark.parametrize(
    "operation_id, method, path, name",
    [
        (
            "GetCustomersCustomer",
            "get",
            "/v1/customers/{c}",
            "get-customers-customer",
        ),
        ("repos/get-content", "get", "/x", "repos-get-content"),
        ("HTTPGetURL", "get", "/x", "http-get-url"),
        (None, "get", "/v1/customers/{customer}", "get-v1-customers-customer"),
        ("___", "post", "/a_b", "post-a-b"),
        ("listAPIs", "get", "/x", "list-apis"),
        ("getIPs", "get", "/x", "get-ips"),
    ],
)
def test_command_name(operation_id, method, path, name):
    assert command_name(operation_id, method, path) == name


def test_load_document_reads_json_and_yaml():
    assert load_document('{"openapi": "3.0.0"}') == {"openapi": "3.0.0"}
    assert load_document("openapi: 3.0.0\npaths: {}\n") == {
        "openapi": "3.0.0",
        "paths": {},
    }


def test_load_document_refuses_a_non_mapping():
    with pytest.raises(OpenAPISpecError) as caught:
        load_document("- a\n- b\n")
    assert str(caught.value) == "the spec is not a JSON or YAML mapping"


def test_an_unknown_tag_is_refused(items):
    with pytest.raises(OpenAPISpecError) as caught:
        build_source(items, tags=["items", "nope"])
    assert str(caught.value) == "no operation tagged 'nope'"


@pytest.mark.parametrize(
    "malformed, reason",
    [
        ({"/x": None}, "/x (not a mapping)"),
        ({"/x": {"get": "nope"}}, "GET /x (not a mapping)"),
    ],
)
def test_what_is_no_operation_is_skipped(malformed, reason):
    paths = {**malformed, "/ok": {"get": {"description": "s"}}}
    source = build_source({"openapi": "3.0.0", "paths": paths})
    assert [op.name for op in source.operations] == ["get-ok"]
    assert _problems({"openapi": "3.0.0", "paths": paths}) == reason
    with pytest.raises(OpenAPISpecError) as caught:
        build_source({"openapi": "3.0.0", "paths": malformed})
    assert str(caught.value) == (
        f"no selected operation can become a command: {reason}"
    )


def test_an_extension_under_paths_is_skipped():
    paths = {"/x": {"get": {"description": "s"}}, "x-meta": {"get": 1}}
    source = build_source({"openapi": "3.0.0", "paths": paths})
    assert [op.name for op in source.operations] == ["get-x"]


@pytest.mark.parametrize(
    "param, reason",
    [
        ({"in": "query", "schema": {}}, "parameter without a name"),
        (
            {"name": "q", "in": "body"},
            "parameter 'q' is not in path, query, header or cookie",
        ),
    ],
)
def test_a_malformed_parameter_is_refused(param, reason):
    paths = {"/x": {"get": {"description": "s", "parameters": [param]}}}
    with pytest.raises(OpenAPISpecError) as caught:
        build_source({"openapi": "3.0.0", "paths": paths})
    assert str(caught.value) == (
        f"no selected operation can become a command: get-x ({reason})"
    )


def test_a_suffixed_name_that_meets_another_input_is_refused():
    paths = {
        "/x/{id}": {
            "post": {
                "description": "s",
                "parameters": [
                    {"name": "id", "in": "path", "required": True},
                    {"name": "id", "in": "query"},
                ],
                "requestBody": {
                    "content": {
                        "application/json": {
                            "schema": {
                                "type": "object",
                                "properties": {"id__path": {}},
                            }
                        }
                    }
                },
            }
        }
    }
    with pytest.raises(OpenAPISpecError) as caught:
        build_source({"openapi": "3.0.0", "paths": paths})
    assert str(caught.value) == (
        "no selected operation can become a command: post-x-id "
        "(two inputs become 'id__path')"
    )


def test_a_percent_encoded_ref_pointer_is_decoded(items):
    items["components"]["schemas"]["Item"]["properties"]["parent"] = {
        "$ref": "#/paths/~1items~1%7Bid%7D%2Fparameters/0/schema"
    }
    schema = _operation(items, "create-item").input_schema
    assert schema["properties"]["parent"] == {"type": "string"}


def test_a_parameter_style_the_cli_cannot_send_is_refused(items):
    items["paths"]["/items/{id}"]["parameters"][0]["style"] = "matrix"
    with pytest.raises(OpenAPISpecError) as caught:
        build_source(items, tags=["admin"])
    assert str(caught.value) == (
        "no selected operation can become a command: replace-item "
        "(parameter 'id' in path uses style 'matrix')"
    )


@pytest.mark.parametrize(
    "paths, reason",
    [
        (
            {
                "/x": {
                    "get": {
                        "description": "s",
                        "parameters": [
                            {
                                "name": "filter",
                                "in": "query",
                                "content": {
                                    "application/octet-stream": {"schema": {}}
                                },
                            }
                        ],
                    }
                }
            },
            "get-x (parameter 'filter' in query is written as "
            "application/octet-stream)",
        ),
        (
            {
                "/x": {
                    "get": {
                        "description": "s",
                        "parameters": [
                            {
                                "name": "filter",
                                "in": "query",
                                "content": {
                                    "application/json": {"schema": {}},
                                    "text/plain": {"schema": {}},
                                },
                            }
                        ],
                    }
                }
            },
            "get-x (parameter 'filter' in query is written as content of "
            "other than one media type)",
        ),
        ({"/x": {"trace": {"description": "s"}}}, "trace-x (TRACE method)"),
        (
            {
                "/x": {
                    "head": {
                        "description": "s",
                        "requestBody": {
                            "content": {"application/json": {"schema": {}}}
                        },
                    }
                }
            },
            "head-x (body on HEAD)",
        ),
    ],
)
def test_an_operation_whose_inputs_cannot_be_written_is_refused(paths, reason):
    with pytest.raises(OpenAPISpecError) as caught:
        build_source({"openapi": "3.0.0", "paths": paths})
    assert str(caught.value) == (
        f"no selected operation can become a command: {reason}"
    )


def test_a_form_body_that_is_not_an_object_is_refused(items):
    content = items["paths"]["/items/{id}"]["put"]["requestBody"]["content"]
    content["application/x-www-form-urlencoded"]["schema"] = {
        "type": "array",
        "items": {"type": "string"},
    }
    with pytest.raises(OpenAPISpecError) as caught:
        build_source(items, tags=["admin"])
    assert str(caught.value) == (
        "no selected operation can become a command: replace-item "
        "(form body that is not an object)"
    )


def test_a_form_field_encoding_on_a_whole_body_is_refused(items):
    form = items["paths"]["/items/{id}"]["put"]["requestBody"]["content"][
        "application/x-www-form-urlencoded"
    ]
    form["schema"]["additionalProperties"] = True
    form["encoding"] = {"name": {"style": "form", "explode": False}}
    with pytest.raises(OpenAPISpecError) as caught:
        build_source(items, tags=["admin"])
    assert str(caught.value) == (
        "no selected operation can become a command: replace-item "
        "(form field 'name' sets an encoding on a body taken whole)"
    )


def test_a_whole_form_body_without_encodings_is_kept(items):
    form = items["paths"]["/items/{id}"]["put"]["requestBody"]["content"][
        "application/x-www-form-urlencoded"
    ]
    form["schema"]["additionalProperties"] = True
    form["encoding"] = {"name": {"style": "form"}}
    op = _operation(items, "replace-item")
    assert op.bindings[-1] == OpenAPIBinding("body", "body_whole", "body")


def test_boolean_schemas_read_as_any_value():
    document = {
        "openapi": "3.1.0",
        "paths": {
            "/x": {
                "post": {
                    "description": "s",
                    "parameters": [
                        {"name": "q", "in": "query", "schema": True}
                    ],
                    "requestBody": {
                        "content": {"application/json": {"schema": True}}
                    },
                }
            }
        },
    }
    op = _operation(document, "post-x")
    assert op.input_schema["properties"] == {"q": {}, "body": {}}
    assert op.bindings[-1] == OpenAPIBinding("body", "body_whole", "body")


@pytest.mark.parametrize(
    "opening",
    [
        {"patternProperties": {"^x-": {"type": "string"}}},
        {"unevaluatedProperties": {"type": "string"}},
        {"nullable": True},
    ],
)
def test_a_body_open_to_more_keys_or_null_goes_under_body(items, opening):
    items["components"]["schemas"]["Item"].update(opening)
    op = _operation(items, "create-item")
    assert op.bindings[-1] == OpenAPIBinding("body", "body_whole", "body")


def test_a_get_with_a_form_that_never_carries_a_field_is_kept():
    form = {
        "type": "object",
        "properties": {},
        "additionalProperties": False,
    }
    document = {
        "openapi": "3.0.0",
        "paths": {
            "/x": {
                "get": {
                    "description": "s",
                    "requestBody": {
                        "content": {
                            "application/x-www-form-urlencoded": {
                                "schema": form
                            }
                        }
                    },
                }
            }
        },
    }
    op = _operation(document, "get-x")
    request = request_of(op, {})
    assert (request.form, request.has_body) == (None, False)


def test_a_get_with_a_form_open_to_any_field_is_refused():
    document = {
        "openapi": "3.0.0",
        "paths": {
            "/x": {
                "get": {
                    "description": "s",
                    "requestBody": {
                        "content": {
                            "application/x-www-form-urlencoded": {
                                "schema": {"type": "object", "properties": {}}
                            }
                        }
                    },
                }
            }
        },
    }
    with pytest.raises(OpenAPISpecError) as caught:
        build_source(document)
    assert str(caught.value) == (
        "no selected operation can become a command: get-x (body on GET)"
    )


_SCHEMALESS = {"application/json": {"examples": {"e": {"value": {}}}}}


@pytest.mark.parametrize(
    "method, content, extra, reason",
    [
        ("get", _SCHEMALESS, {}, None),
        ("head", _SCHEMALESS, {}, None),
        ("get", _SCHEMALESS, {"required": False}, None),
        # Only a literal true marks it required, on both hosts.
        ("get", _SCHEMALESS, {"required": "false"}, None),
        ("get", _SCHEMALESS, {"required": True}, "body on GET"),
        (
            "get",
            {**_SCHEMALESS, "text/plain": {"schema": {}}},
            {},
            "body on GET",
        ),
    ],
)
def test_an_optional_body_without_a_schema_on_get_is_none(
    method, content, extra, reason
):
    op = {"description": "s", "requestBody": {"content": content, **extra}}
    document = {"openapi": "3.0.0", "paths": {"/x": {method: op}}}
    if reason is not None:
        with pytest.raises(OpenAPISpecError) as caught:
            build_source(document)
        assert str(caught.value) == (
            f"no selected operation can become a command: get-x ({reason})"
        )
        return
    (built,) = build_source(document).operations
    assert built.body is None
    assert built.bindings == ()


def test_an_optional_body_without_a_schema_on_post_is_kept():
    op = {"description": "s", "requestBody": {"content": _SCHEMALESS}}
    document = {"openapi": "3.0.0", "paths": {"/x": {"post": op}}}
    (built,) = build_source(document).operations
    assert built.body == "application/json"
    assert built.bindings == (OpenAPIBinding("body", "body_whole", "body"),)


def test_a_body_with_additional_properties_goes_under_body(items):
    schema = items["components"]["schemas"]["Item"]
    schema["additionalProperties"] = {"type": "string"}
    op = _operation(items, "create-item")
    assert op.bindings[-1] == OpenAPIBinding("body", "body_whole", "body")


def test_an_operation_on_another_server_is_skipped(items):
    items["servers"] = [{"url": "https://api.example.com"}]
    items["paths"]["/items"]["post"]["servers"] = [
        {"url": "https://uploads.example.com"}
    ]
    items["paths"]["/items/{id}"]["servers"] = [
        {"url": "https://api.example.com"}
    ]
    source = build_source(items)
    assert [op.name for op in source.operations] == [
        "list-items",
        "replace-item",
        "post-items-id-tags",
    ]
    assert _problems(items) == "create-item (names its own servers)"


_METEO = "https://api.open-meteo.com/v1"


def _forecast(servers, on_path=False):
    get = {"operationId": "getForecast", "description": "s"}
    item = {"get": get}
    (item if on_path else get)["servers"] = [{"url": url} for url in servers]
    return {"openapi": "3.0.0", "paths": {"/forecast": item}}


@pytest.mark.parametrize(
    "servers, on_path, base_url, installs",
    [
        ([_METEO], False, _METEO, True),
        ([_METEO], True, _METEO, True),
        ([_METEO + "/"], False, _METEO, True),
        ([_METEO], False, _METEO + "/", True),
        (["https://other.example", _METEO], False, _METEO, True),
        (["https://api.open-meteo.com"], False, _METEO, False),
        ([_METEO + "beta"], False, _METEO, False),
    ],
)
def test_own_servers_that_include_base_url_are_accepted(
    servers, on_path, base_url, installs
):
    document = _forecast(servers, on_path)
    if installs:
        source = build_source(document, base_url=base_url)
        assert [op.name for op in source.operations] == ["get-forecast"]
        return
    with pytest.raises(OpenAPISpecError) as caught:
        build_source(document, base_url=base_url)
    assert str(caught.value) == (
        "no selected operation can become a command: get-forecast (names "
        "its own servers)"
    )


def test_a_referenced_path_item_does_not_expand_unselected_operations(items):
    items["components"]["pathItems"] = {
        "Health": {
            "get": {"operationId": "getHealth", "description": "Check."},
            "post": {
                "operationId": "postHealth",
                "description": "Poke.",
                "requestBody": {
                    "content": {
                        "application/json": {
                            "schema": {"$ref": "https://elsewhere/x.json"}
                        }
                    }
                },
            },
        }
    }
    items["paths"]["/health"] = {"$ref": "#/components/pathItems/Health"}
    source = build_source(items, operations=["getHealth"])
    assert [op.name for op in source.operations] == ["get-health"]


def test_literal_values_and_property_names_are_not_refs(items):
    item = items["components"]["schemas"]["Item"]
    item["properties"]["$ref"] = {"type": "string"}
    item["properties"]["name"]["example"] = {"$ref": "customer-123"}
    flags = {"dependentSchemas": {"$ref": {"required": ["enabled"]}}}
    item["properties"]["flags"] = flags
    props = _operation(items, "create-item").input_schema["properties"]
    assert props["ref"] == {"type": "string", "description": "Sent as `$ref`."}
    assert props["name"]["example"] == {"$ref": "customer-123"}
    assert props["flags"] == flags


def test_each_type_is_kept_once_where_in_place_takes_too_many_nodes(items):
    leaf = {
        "type": "string",
        "description": "d" * NODE_CHARS * MAX_INLINE_NODES,
    }
    schemas = items["components"]["schemas"]
    schemas["S0"] = leaf
    for level in range(1, 4):
        below = {"$ref": f"#/components/schemas/S{level - 1}"}
        schemas[f"S{level}"] = {
            "type": "object",
            "properties": {"a": below, "b": below},
        }
    body = items["paths"]["/items"]["post"]["requestBody"]["content"]
    body["application/json"]["schema"] = {"$ref": "#/components/schemas/S3"}

    def pair(name: str) -> dict[str, Any]:
        below = {"$ref": f"#/$defs/{name}"}
        return {"type": "object", "properties": {"a": below, "b": below}}

    assert _operation(items, "create-item").input_schema == {
        "type": "object",
        "properties": {"a": pair("S1"), "b": pair("S1")},
        "$defs": {"S0": leaf, "S1": pair("S0")},
    }


def test_types_past_the_limit_are_given_by_name_the_nearest_first(items):
    names = ["Near", "Next", "Far"]
    schemas = items["components"]["schemas"]
    for name, below in zip(names, [*names[1:], "Last"], strict=True):
        ref = {"$ref": f"#/components/schemas/{below}"}
        schemas[name] = {
            "type": "object",
            "description": f"{name}.",
            "properties": {"below": ref},
            "example": "x" * (NODE_CHARS * MAX_SCHEMA_NODES * 2 // 5),
        }
    schemas["Last"] = {"enum": ["a"]}
    near = {"type": "array", "items": {"$ref": "#/components/schemas/Near"}}
    body = items["paths"]["/items"]["post"]["requestBody"]["content"]
    body["application/json"]["schema"] = {
        "type": "object",
        "properties": {"list": near},
    }
    schema = _operation(items, "create-item").input_schema
    assert schema["properties"] == {
        "list": {"type": "array", "items": {"$ref": "#/$defs/Near"}}
    }
    defs = schema["$defs"]
    assert list(defs) == names
    assert defs["Next"]["properties"] == {"below": {"$ref": "#/$defs/Far"}}
    assert defs["Far"] == {
        "title": "Far",
        "type": "object",
        "description": "Far.",
    }


def _chain(items, levels):
    schemas = {"S0": {"type": "string"}}
    for level in range(1, levels + 1):
        below = {"$ref": f"#/components/schemas/S{level - 1}"}
        schemas[f"S{level}"] = {"type": "object", "properties": {"a": below}}
    items["components"]["schemas"].update(schemas)
    body = items["paths"]["/items"]["post"]["requestBody"]["content"]
    body["application/json"]["schema"] = {
        "$ref": f"#/components/schemas/S{levels}"
    }


def test_a_schema_nested_within_the_depth_limit_builds(items):
    _chain(items, MAX_SCHEMA_DEPTH // 2 - 8)
    assert _operation(items, "create-item").name == "create-item"


def test_a_chain_of_types_longer_than_schemas_may_nest_builds(items):
    _chain(items, MAX_SCHEMA_DEPTH * 2)
    defs = _operation(items, "create-item").input_schema["$defs"]
    assert len(defs) == MAX_SCHEMA_DEPTH * 2 - 1


def test_a_schema_nested_past_the_depth_limit_is_skipped(items):
    schema: dict[str, Any] = {"type": "string"}
    for _ in range(MAX_SCHEMA_DEPTH):
        schema = {"not": schema}
    items["components"]["schemas"]["Item"]["properties"]["deep"] = schema
    source = build_source(items, tags=["items"])
    assert [op.name for op in source.operations] == ["list-items"]
    assert _problems(items, tags=["items"]) == (
        f"create-item (its schemas nest past {MAX_SCHEMA_DEPTH} levels)"
    )


def test_a_composed_body_goes_under_body(items):
    schema = items["components"]["schemas"]["Item"]
    schema["allOf"] = [{"required": ["age"], "properties": {"age": {}}}]
    op = _operation(items, "create-item")
    assert op.bindings[-1] == OpenAPIBinding("body", "body_whole", "body")


# Operations of the most nodes one may take that fit ``MAX_SPEC_NODES``.
_MOST = MAX_SPEC_NODES // MAX_SCHEMA_NODES


def _heavy(operations: int, nodes: int) -> dict[str, Any]:
    """Operations whose bodies each take ``nodes`` and a few more, in
    instance data."""
    schema = {
        "type": "object",
        "properties": {"a": {"example": list(range(nodes))}},
    }
    post = {
        "description": "d",
        "requestBody": {"content": {"application/json": {"schema": schema}}},
    }
    return {
        "openapi": "3.0.0",
        "paths": {f"/op{i}": {"post": post} for i in range(operations)},
    }


def test_operations_within_the_spec_budget_build():
    document = _heavy(_MOST, MAX_SCHEMA_NODES - 50)
    assert len(build_source(document).operations) == _MOST


def test_operations_past_the_spec_budget_together_are_refused():
    with pytest.raises(OpenAPISpecError) as caught:
        build_source(_heavy(_MOST + 1, MAX_SCHEMA_NODES - 50))
    assert str(caught.value) == (
        f"the selected operations' schemas expand past {MAX_SPEC_NODES} "
        "nodes; narrow them with tags or operations"
    )


@pytest.mark.asyncio
async def test_operations_stop_at_the_memory_the_workspace_has():
    made: list[str] = []
    document = _heavy(_MOST, MAX_SCHEMA_NODES - 50)
    document["paths"]["/op0"]["post"]["tags"] = ["heavy"]

    async def build() -> None:
        build_source(document, check=lambda one: made.append(one.name))

    budget = MemoryBudget(5 * ITEM_BYTES * MAX_SCHEMA_NODES, lambda: 0)
    with pytest.raises(OpenAPISelectionError) as caught:
        await run_with_memory(budget, build())
    assert str(caught.value) == (
        "the selected operations take more memory than is left; narrow them "
        f"with tags or operations. Tags: heavy ({_MOST})"
    )
    assert len(made) < 10


def test_operations_skipped_for_size_count_toward_the_spec_budget():
    with pytest.raises(OpenAPISpecError) as caught:
        build_source(_heavy(1, MAX_SCHEMA_NODES))
    assert str(caught.value) == (
        "no selected operation can become a command: post-op0 (its schemas "
        f"expand past {MAX_SCHEMA_NODES} nodes)"
    )
    with pytest.raises(OpenAPISpecError) as caught:
        build_source(_heavy(_MOST, MAX_SCHEMA_NODES))
    assert str(caught.value).startswith(
        f"the selected operations' schemas expand past {MAX_SPEC_NODES} nodes"
    )


@pytest.mark.parametrize(
    "key, value",
    [
        ("example", list(range(MAX_SCHEMA_NODES))),
        ("example", "x" * (NODE_CHARS * MAX_SCHEMA_NODES)),
        ("x-sample", list(range(MAX_SCHEMA_NODES))),
    ],
    ids=["many values", "long text", "extension"],
)
def test_instance_data_counts_toward_the_budget(items, key, value):
    items["components"]["schemas"]["Item"]["properties"]["name"][key] = value
    assert _problems(items, tags=["items"]) == (
        f"create-item (its schemas expand past {MAX_SCHEMA_NODES} nodes)"
    )


def test_text_counts_in_code_points(items):
    text = "\U0001f600" * (NODE_CHARS * MAX_SCHEMA_NODES * 3 // 4)
    limit = items["paths"]["/items"]["get"]["parameters"][0]
    limit["schema"]["example"] = text
    assert _operation(items, "list-items").name == "list-items"


def test_property_names_count_toward_the_budget(items):
    name = "p" * (NODE_CHARS * MAX_SCHEMA_NODES)
    items["components"]["schemas"]["Item"]["properties"][name] = {}
    assert _problems(items, tags=["items"]) == (
        f"create-item (its schemas expand past {MAX_SCHEMA_NODES} nodes)"
    )
