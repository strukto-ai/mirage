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
from typing import Any

import pytest

from mirage.core.openapi.schema import safe_names
from mirage.core.openapi.spec import build_source
from mirage.core.openapi.types import OpenAPIOperation
from mirage.utils.records import as_object

ID = {"type": "string", "readOnly": True}
SECRET = {"type": "string", "writeOnly": True}
NAME = {"type": "string"}


def _posted(
    schema: dict[str, Any],
    schemas: dict[str, Any] | None = None,
    openapi: str = "3.1.0",
    media: str = "application/json",
) -> OpenAPIOperation:
    """The one operation of a document whose POST takes ``schema`` and
    answers it as JSON, with ``schemas`` beside it."""
    answer = {"content": {"application/json": {"schema": schema}}}
    post = {
        "description": "d",
        "requestBody": {
            "required": True,
            "content": {media: {"schema": schema}},
        },
        "responses": {"200": answer},
    }
    (op,) = build_source(
        {
            "openapi": openapi,
            "paths": {"/x": {"post": post}},
            "components": {"schemas": schemas or {}},
        }
    ).operations
    return op


def _object(properties: dict[str, Any], *required: str) -> dict[str, Any]:
    needed = {"required": list(required)} if required else {}
    return {"type": "object", "properties": properties, **needed}


def test_a_request_leaves_out_what_is_read_only_and_an_answer_write_only():
    properties = {"id": ID, "secret": SECRET, "name": NAME}
    op = _posted(_object(properties, "id", "secret", "name"))
    assert op.input_schema == _object(
        {"secret": SECRET, "name": NAME}, "secret", "name"
    )
    assert op.output_schema == _object({"id": ID, "name": NAME}, "id", "name")


def test_read_only_properties_are_left_out_at_any_depth():
    owner = _object({"id": ID, "name": NAME}, "id")
    op = _posted(
        _object(
            {
                "owner": owner,
                "list": {"type": "array", "items": owner},
                "map": {"type": "object", "additionalProperties": owner},
                "either": {"oneOf": [owner, NAME]},
            }
        )
    )
    left = _object({"name": NAME})
    assert op.input_schema["properties"] == {
        "owner": left,
        "list": {"type": "array", "items": left},
        "map": {"type": "object", "additionalProperties": left},
        "either": {"oneOf": [left, NAME]},
    }


def test_every_schema_that_makes_up_the_object_leaves_one_out():
    base = _object({"id": ID, "kind": NAME}, "id", "kind")
    more = {"properties": {"name": NAME}, "required": ["id", "name"]}
    pet = {
        "allOf": [{"$ref": "#/components/schemas/Base"}, more],
        "required": ["id"],
    }
    item = {**base, "anyOf": [{"required": ["id", "kind"]}]}
    op = _posted(_object({"pet": pet, "item": item}), {"Base": base})
    assert op.input_schema["properties"] == {
        "pet": {
            "allOf": [
                _object({"kind": NAME}, "kind"),
                {"properties": {"name": NAME}, "required": ["name"]},
            ]
        },
        "item": {
            **_object({"kind": NAME}, "kind"),
            "anyOf": [{"required": ["kind"]}],
        },
    }


def test_one_declared_without_the_mark_somewhere_stays():
    base = {"properties": {"id": ID}, "required": ["id"]}
    pet = {"allOf": [base, {"properties": {"id": NAME}}]}
    op = _posted(_object({"pet": pet}))
    assert op.input_schema["properties"] == {"pet": pet}


def test_the_mark_of_a_property_written_as_a_reference_is_read():
    marked = {"$ref": "#/components/schemas/Id"}
    described = {"allOf": [marked], "description": "Its id."}
    op = _posted(_object({"a": marked, "b": described, "c": NAME}), {"Id": ID})
    assert op.input_schema["properties"] == {"c": NAME}


def test_a_parameter_whose_own_schema_is_read_only_stays():
    path_id = {"name": "id", "in": "path", "required": True, "schema": ID}
    paths = {"/x/{id}": {"get": {"parameters": [path_id]}}}
    (op,) = build_source({"openapi": "3.1.0", "paths": paths}).operations
    assert op.input_schema["required"] == ["id"]


def test_a_type_kept_under_defs_leaves_them_out():
    child = {"$ref": "#/components/schemas/Node"}
    node = _object({"id": ID, "name": NAME, "child": child}, "id")
    left = _object({"name": NAME, "child": {"$ref": "#/$defs/Node"}})
    op = _posted(child, {"Node": node})
    assert op.input_schema == {**left, "$defs": {"Node": left}}


def test_the_mark_of_a_type_one_under_defs_refers_to_is_read():
    child = {"$ref": "#/components/schemas/Node"}
    node = _object(
        {
            "id": {"$ref": "#/components/schemas/Alias"},
            "key": {"$ref": "#/components/schemas/Id", "readOnly": False},
            "other": {"$ref": "#/components/schemas/Gone"},
            "child": child,
        },
        "id",
        "key",
    )
    alias = {"$ref": "#/components/schemas/Id"}
    op = _posted(child, {"Node": node, "Id": ID, "Alias": alias})
    assert as_object(op.input_schema["$defs"])["Node"] == _object(
        {
            "key": {"readOnly": False, "$ref": "#/$defs/Id"},
            "other": {"title": "Gone"},
            "child": {"$ref": "#/$defs/Node"},
        },
        "key",
    )


PET = {"type": "object", "properties": {"name": NAME}}
REF = {"$ref": "#/components/schemas/Pet"}
NOTHING = {"type": "null"}


def _nested(schema: dict[str, Any], openapi: str = "3.0.3") -> Any:
    op = _posted(
        _object({"in": _object({"schema": schema})}), {"Pet": PET}, openapi
    )
    return op.input_schema["properties"]["in"]["properties"]["schema"]


@pytest.mark.parametrize(
    "schema, read",
    [
        ({"type": "string"}, {"type": ["string", "null"]}),
        (
            {"type": "string", "enum": ["a"]},
            {"type": ["string", "null"], "enum": ["a", None]},
        ),
        ({"enum": ["a", None]}, {"enum": ["a", None]}),
        (
            {"allOf": [REF], "description": "Its pet."},
            {
                "description": "Its pet.",
                "anyOf": [{"allOf": [PET]}, NOTHING],
            },
        ),
        (
            {"oneOf": [REF, NAME], "default": None},
            {"default": None, "anyOf": [{"oneOf": [PET, NAME]}, NOTHING]},
        ),
        (
            {"type": "object", "anyOf": [REF]},
            {"anyOf": [{"type": "object", "anyOf": [PET]}, NOTHING]},
        ),
    ],
)
def test_a_value_openapi_30_lets_be_null_reads_as_null_too(schema, read):
    assert _nested({**schema, "nullable": True}) == read
    assert "nullable" not in _nested({**schema, "nullable": False})


def test_a_31_document_is_left_as_written():
    schema = {"type": "string", "nullable": True}
    assert _nested(schema, "3.1.0") == schema


def test_the_option_of_a_json_field_can_send_null():
    schema = _object({"note": {"type": "string", "nullable": True}})
    op = _posted(schema, openapi="3.0.3")
    assert op.input_schema["properties"] == {
        "note": {"anyOf": [{"type": "string"}, {"const": None}]}
    }
    form = _posted(
        schema,
        openapi="3.0.3",
        media="application/x-www-form-urlencoded",
    )
    assert form.input_schema["properties"] == {
        "note": {"type": ["string", "null"]}
    }


def test_a_type_and_keys_named_as_an_object_is_built_are_read():
    proto = {"__proto__": {"title": "P"}}
    child = {"$ref": "#/components/schemas/__proto__"}
    schema = {
        **_object({**proto, "child": child}),
        "patternProperties": proto,
    }
    op = _posted(child, {"__proto__": schema})
    assert list(op.input_schema["properties"]) == ["body"]
    assert list(op.input_schema["$defs"]) == ["__proto__"]


@pytest.mark.parametrize(
    "names, safe",
    [
        (["a", "B-2", "x.y", "_id"], ["a", "B-2", "x.y", "_id"]),
        (
            ["ids[]", "filter[status]", "f[a][gte]", "$top", "@type"],
            ["ids", "filter_status", "f_a_gte", "top", "type"],
        ),
        (["ids[]", "ids", "ids{}"], ["ids_2", "ids", "ids_3"]),
        (["日本", "[]"], ["input", "input_2"]),
        (["x" * 65, "x" * 66], ["x" * 60, f"{'x' * 60}_2"]),
    ],
)
def test_safe_names(names, safe):
    assert safe_names(names) == safe


def test_the_name_the_service_takes_is_kept_in_binding_and_description():
    listed = {"type": "array", "items": NAME}
    parameters = [
        {
            "name": "ids[]",
            "in": "query",
            "schema": listed,
            "description": "Which.",
        },
        {"name": "ids", "in": "query", "schema": listed},
    ]
    paths = {"/x": {"get": {"parameters": parameters}}}
    (op,) = build_source({"openapi": "3.1.0", "paths": paths}).operations
    assert op.input_schema["properties"] == {
        "ids_2": {**listed, "description": "Which. Sent as `ids[]`."},
        "ids": listed,
    }
    assert [(b.key, b.name) for b in op.bindings] == [
        ("ids_2", "ids[]"),
        ("ids", "ids"),
    ]
    json.dumps(op.input_schema)
