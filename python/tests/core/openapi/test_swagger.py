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

from typing import Any

import pytest

from mirage.core.openapi.errors import OpenAPISpecError
from mirage.core.openapi.request import request_of
from mirage.core.openapi.spec import build_source
from mirage.core.openapi.types import OpenAPIBinding, OpenAPIOperation

ID = {"name": "id", "in": "path", "type": "string", "required": True}
TAGS = {"type": "array", "items": {"type": "string"}}


def _one(
    operation: dict[str, Any],
    document: dict[str, Any] | None = None,
    item: dict[str, Any] | None = None,
) -> OpenAPIOperation:
    """The one operation of a Swagger 2.0 document."""
    path = {**(item or {}), "post": {"summary": "s", **operation}}
    (op,) = build_source(
        {"swagger": "2.0", "paths": {"/pets/{id}": path}, **(document or {})}
    ).operations
    return op


def test_a_parameter_writes_its_schema_among_its_own_keys():
    limit = {
        "name": "limit",
        "in": "query",
        "description": "How many.",
        "type": "integer",
        "maximum": 10,
        "exclusiveMaximum": True,
        "x-nullable": True,
        "allowEmptyValue": True,
    }
    op = _one(
        {"parameters": [{"$ref": "#/parameters/Limit"}]},
        {"parameters": {"Limit": limit}},
    )
    assert op.input_schema == {
        "type": "object",
        "properties": {
            "limit": {
                "type": ["integer", "null"],
                "description": "How many.",
                "exclusiveMaximum": 10,
            },
            "id": {
                "type": "string",
                "description": "The {id} part of the path.",
            },
        },
        "required": ["id"],
    }


@pytest.mark.parametrize(
    "location, written, sent",
    [
        ("query", {}, "tags=a%2Cb,c"),
        ("query", {"collectionFormat": "csv"}, "tags=a%2Cb,c"),
        ("query", {"collectionFormat": "ssv"}, "tags=a%2Cb%20c"),
        ("query", {"collectionFormat": "pipes"}, "tags=a%2Cb%7Cc"),
        ("query", {"collectionFormat": "multi"}, "tags=a%2Cb&tags=c"),
        ("header", {"collectionFormat": "csv"}, "a,b,c"),
    ],
)
def test_a_list_is_written_as_its_collection_format_says(
    location, written, sent
):
    tags = {"name": "tags", "in": location, **TAGS, **written}
    op = _one({"parameters": [ID, tags]})
    request = request_of(op, {"id": "1", "tags": ["a,b", "c"]})
    query = "&".join("=".join(pair) for pair in request.query)
    assert (query or request.headers["tags"]) == sent


@pytest.mark.parametrize(
    "location, written, style",
    [("query", "tsv", "tsv"), ("path", "pipes", "pipeDelimited")],
)
def test_a_list_no_style_writes_is_skipped(location, written, style):
    tags = {"name": "tags", "in": location, **TAGS}
    with pytest.raises(OpenAPISpecError) as caught:
        _one({"parameters": [{**tags, "collectionFormat": written}]})
    assert str(caught.value).endswith(
        f"post-pets-id (parameter 'tags' in {location} uses style {style!r})"
    )


def test_a_body_parameter_is_sent_as_the_type_the_operation_consumes():
    owner = {"type": "object", "properties": {"age": {"type": "integer"}}}
    pet = {
        "type": "object",
        "properties": {
            "name": {"type": "string"},
            "owner": {"$ref": "#/definitions/Owner"},
        },
        "required": ["name"],
    }
    body = {
        "name": "pet",
        "in": "body",
        "required": True,
        "schema": {"$ref": "#/definitions/Pet"},
    }
    definitions = {"Pet": pet, "Owner": owner}
    op = _one(
        {"parameters": [body]},
        {"definitions": definitions},
        {"parameters": [ID]},
    )
    assert op.body == "application/json"
    assert op.input_schema == {
        "type": "object",
        "properties": {
            "id": {"type": "string"},
            "name": {"type": "string"},
            "owner": owner,
        },
        "required": ["id", "name"],
    }
    document = {
        "definitions": definitions,
        "consumes": ["application/xml", "application/vnd.api+json"],
    }
    assert _one({"parameters": [body]}, document).body == (
        "application/vnd.api+json"
    )
    csv = {"parameters": [body], "consumes": ["text/csv"]}
    assert _one(csv, document).body == "text/csv"


def test_form_data_parameters_are_sent_as_a_form():
    name = {
        "name": "name",
        "in": "formData",
        "type": "string",
        "required": True,
        "description": "Its name.",
    }
    tags = {"name": "tags", "in": "formData", **TAGS}
    codes = {"name": "codes", "in": "formData", **TAGS}
    op = _one(
        {
            "parameters": [
                ID,
                name,
                {**tags, "collectionFormat": "multi"},
                codes,
            ]
        }
    )
    assert op.body == "application/x-www-form-urlencoded"
    assert op.input_schema["required"] == ["id", "name"]
    assert op.input_schema["properties"]["name"] == {
        "type": "string",
        "description": "Its name.",
    }
    assert op.input_schema["properties"]["tags"] == TAGS
    request = request_of(
        op,
        {"id": "1", "name": "Rex", "tags": ["a", "b"], "codes": ["x", "y"]},
    )
    assert ["=".join(pair) for pair in request.form or ()] == [
        "name=Rex",
        "tags=a",
        "tags=b",
        "codes=x,y",
    ]


@pytest.mark.parametrize(
    "extra, kind, style",
    [
        ({}, "file", "file"),
        ({"consumes": ["multipart/form-data"]}, "string", None),
    ],
)
def test_a_form_with_a_file_or_only_multipart_is_multipart(extra, kind, style):
    photo = {"name": "photo", "in": "formData", "type": kind}
    op = _one({"parameters": [ID, photo], **extra})
    assert op.body == "multipart/form-data"
    assert op.bindings[1] == OpenAPIBinding("photo", "body", "photo", style)


@pytest.mark.parametrize(
    "written, sent",
    [
        ({}, [b"a b,c"]),
        ({"collectionFormat": "csv"}, [b"a b,c"]),
        ({"collectionFormat": "ssv"}, [b"a b c"]),
        ({"collectionFormat": "pipes"}, [b"a b|c"]),
        ({"collectionFormat": "multi"}, [b"a b", b"c"]),
    ],
)
def test_a_list_beside_a_file_is_written_as_its_collection_format_says(
    written, sent
):
    photo = {"name": "photo", "in": "formData", "type": "file"}
    tags = {"name": "tags", "in": "formData", **TAGS, **written}
    op = _one({"parameters": [ID, photo, tags]})
    request = request_of(op, {"id": "1", "tags": ["a b", "c"]})
    assert [part.data for part in request.parts or ()] == sent


def test_a_list_beside_a_file_that_no_style_writes_is_skipped():
    photo = {"name": "photo", "in": "formData", "type": "file"}
    tags = {"name": "tags", "in": "formData", **TAGS}
    with pytest.raises(OpenAPISpecError) as caught:
        _one({"parameters": [ID, photo, {**tags, "collectionFormat": "tsv"}]})
    assert str(caught.value).endswith(
        "post-pets-id (form field 'tags' uses style 'tsv')"
    )


def test_the_answer_a_json_operation_gives_is_read():
    secret = {"type": "string", "x-nullable": True}
    pet = {"type": "object", "properties": {"secret": secret}}
    responses = {
        "200": {"$ref": "#/responses/Pet"},
        "404": {"description": "None."},
    }
    document = {"responses": {"Pet": {"description": "A pet.", "schema": pet}}}
    assert _one({"responses": responses}, document).output_schema == {
        "type": "object",
        "properties": {"secret": {"type": ["string", "null"]}},
    }
    csv = {"responses": responses, "produces": ["text/csv"]}
    assert _one(csv, document).output_schema is None
    done = {"responses": {"204": {"description": "Done."}}}
    assert _one(done).output_schema is None


@pytest.mark.parametrize("version", [2, 2.0, "2.0"])
def test_the_version_is_read_as_json_and_yaml_write_it(version):
    source = build_source({"swagger": version, "paths": {"/x": {"get": {}}}})
    assert [op.name for op in source.operations] == ["get-x"]
