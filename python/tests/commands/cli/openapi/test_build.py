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

import pytest

from mirage.commands.cli.openapi import build_cli, discover_source, openapi_cli
from mirage.core.openapi.errors import OpenAPISpecError
from mirage.core.openapi.spec import build_source
from tests.fixtures.openapi_server import SPEC, TITLE, served_openapi


def test_each_operation_becomes_a_leaf_taking_its_options():
    cli = build_cli(build_source(SPEC))
    assert cli.spec.name == "openapi"
    assert cli.spec.description == TITLE
    leaves = {leaf.name: leaf for leaf in cli.spec.subcommands}
    assert list(leaves) == [
        "list-items",
        "create-item",
        "replace-item",
        "upload",
        "set-avatar",
        "put-blob",
        "list-pages",
    ]
    assert leaves["create-item"].description == "Create an item."
    assert all(
        argument.names[0].startswith("--")
        for leaf in leaves.values()
        for argument in leaf.arguments
    )
    assert cli.spec.epilog == (
        "Each subcommand takes its arguments as flags; its --help lists them."
    )


def test_only_a_reading_method_is_not_a_write():
    cli = build_cli(build_source(SPEC))
    assert {name: h.write for name, h in cli.handlers.items()} == {
        "list-items": False,
        "create-item": True,
        "replace-item": True,
        "upload": True,
        "set-avatar": True,
        "put-blob": True,
        "list-pages": False,
    }


def test_an_operation_whose_command_is_taken_reads_its_method_and_path():
    spec = copy.deepcopy(SPEC)
    spec["paths"]["/items"]["get"]["operationId"] = "create_item"
    leaves = build_cli(build_source(spec)).spec.subcommands
    assert [leaf.name for leaf in leaves][:2] == ["create-item", "post-items"]


def test_operations_whose_method_and_path_read_the_same_are_numbered():
    paths = {
        p: {"get": {"description": "s"}} for p in ("/a-b", "/a/b", "/a_b")
    }
    leaves = build_cli(
        build_source({"openapi": "3.0.0", "paths": paths})
    ).spec.subcommands
    assert [leaf.name for leaf in leaves] == [
        "get-a-b",
        "get-a-b-2",
        "get-a-b-3",
    ]


def test_a_nullable_file_list_takes_its_option_again_for_each_file():
    files = {
        "type": "array",
        "nullable": True,
        "items": {"type": "string", "format": "binary"},
    }
    body = {"type": "object", "properties": {"attachments": files}}
    paths = {
        "/mail": {
            "post": {
                "operationId": "send",
                "description": "s",
                "requestBody": {
                    "content": {"multipart/form-data": {"schema": body}}
                },
            }
        }
    }
    cli = build_cli(build_source({"openapi": "3.0.0", "paths": paths}))
    leaf = cli.spec.subcommands[0]
    assert [(a.names, a.action) for a in leaf.arguments] == [
        (("--attachments",), "append")
    ]


def test_a_nullable_31_file_is_still_a_file():
    one = {"type": ["string", "null"], "format": "binary"}
    many = {"type": ["array", "null"], "items": one}
    body = {"type": "object", "properties": {"one": one, "many": many}}
    paths = {
        "/mail": {
            "post": {
                "operationId": "send",
                "description": "s",
                "requestBody": {
                    "content": {"multipart/form-data": {"schema": body}}
                },
            }
        }
    }
    cli = build_cli(build_source({"openapi": "3.1.0", "paths": paths}))
    leaf = cli.spec.subcommands[0]
    assert [(a.names, a.type, a.action) for a in leaf.arguments] == [
        (("--one",), "path", "store"),
        (("--many",), "path", "append"),
    ]


def test_building_an_input_with_no_option_name_is_refused():
    paths = {
        "/search": {
            "get": {
                "operationId": "searchItems",
                "description": "s",
                "parameters": [
                    {
                        "name": "help",
                        "in": "query",
                        "schema": {"type": "string"},
                    }
                ],
            }
        }
    }
    with pytest.raises(OpenAPISpecError) as caught:
        build_cli(build_source({"openapi": "3.0.0", "paths": paths}))
    assert str(caught.value) == (
        "operation 'search-items': property 'help' has no option name of "
        "its own"
    )


@pytest.mark.asyncio
async def test_the_spec_is_read_from_its_url():
    async with served_openapi() as fake:
        cli = await openapi_cli(
            {"spec": fake.spec_url, "base_url": fake.url, "tags": None}
        )
    assert cli.source is not None
    assert [op.name for op in cli.source.operations] == [
        "list-items",
        "create-item",
        "replace-item",
        "upload",
        "set-avatar",
        "put-blob",
        "list-pages",
    ]


@pytest.mark.asyncio
async def test_discovery_preserves_non_flag_inputs_for_structured_calls():
    spec = copy.deepcopy(SPEC)
    op = spec["paths"]["/items"]["get"]
    op["parameters"][0]["name"] = "help"
    config = {
        "spec": "./items.yaml",
        "base_url": "https://example.org",
        "operations": ["listItems"],
    }
    source = await discover_source(config, spec, shell=False)
    assert [op.name for op in source.operations] == ["list-items"]
    assert source.operations[0].bindings[0].key == "help"
    with pytest.raises(OpenAPISpecError, match="no option name"):
        await discover_source(config, spec)


@pytest.mark.asyncio
async def test_discovery_keeps_an_existing_source_when_building_the_cli():
    source = await discover_source(
        {"spec": "./items.yaml", "base_url": "https://example.org"}, SPEC
    )
    assert build_cli(source).source is source


@pytest.mark.asyncio
async def test_a_given_document_is_used_as_is():
    cli = await openapi_cli(
        {
            "spec": "./items.yaml",
            "base_url": "http://x",
            "operations": ["listItems"],
        },
        document=SPEC,
    )
    assert [leaf.name for leaf in cli.spec.subcommands] == ["list-items"]


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "unsupported, refusal",
    [
        ({}, None),
        (
            {"unsupported": "refuse"},
            "operations that cannot become commands: trace-health (TRACE "
            "method)",
        ),
    ],
)
async def test_openapi_cli_passes_base_url_and_unsupported(
    unsupported, refusal
):
    url = "https://api.open-meteo.com/v1"
    get = {"operationId": "getForecast", "description": "s"}
    get["servers"] = [{"url": url}]
    paths = {"/forecast": {"get": get}, "/health": {"trace": {}}}
    document = {"openapi": "3.0.0", "paths": paths}
    config = {"spec": "./m.json", "base_url": url, **unsupported}
    if refusal is None:
        cli = await openapi_cli(config, document)
        assert [leaf.name for leaf in cli.spec.subcommands] == ["get-forecast"]
        return
    with pytest.raises(OpenAPISpecError) as caught:
        await openapi_cli(config, document)
    assert str(caught.value) == refusal


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "sends, keys",
    [
        ({}, ["Api-Version", "key", "X-Api-Key", "q"]),
        (
            {"headers": {"api-version": "2026-01-01"}},
            ["key", "X-Api-Key", "q"],
        ),
        (
            {"auth": {"type": "header", "name": "x-api-key", "token": "t"}},
            ["Api-Version", "key", "q"],
        ),
        (
            {"auth": {"type": "query", "name": "key", "token": "t"}},
            ["Api-Version", "X-Api-Key", "q"],
        ),
    ],
)
async def test_no_command_asks_for_a_value_every_call_carries(sends, keys):
    required = {"required": True, "schema": {"type": "string"}}
    parameters = [
        {"name": "Api-Version", "in": "header", **required},
        {"name": "key", "in": "query", **required},
        {"name": "X-Api-Key", "in": "header", **required},
        {"name": "q", "in": "query", **required},
    ]
    document = {
        "openapi": "3.1.0",
        "paths": {"/x": {"get": {"parameters": parameters}}},
    }
    config = {
        "spec": "./x.json",
        "base_url": "https://api.example.org",
        **sends,
    }
    (op,) = (await discover_source(config, document)).operations
    assert list(op.input_schema["properties"]) == keys
    assert op.input_schema["required"] == keys


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "setting, outcome",
    [
        ({}, ["list-items"]),
        (
            {"unsupported": "refuse"},
            "operations that cannot become commands: search-items "
            "(property 'help' has no option name of its own)",
        ),
    ],
)
async def test_an_input_with_no_option_name_is_unsupported(setting, outcome):
    help_query = {"name": "help", "in": "query", "schema": {"type": "string"}}
    paths = {
        "/items": {"get": {"operationId": "listItems", "description": "l"}},
        "/search": {
            "get": {
                "operationId": "searchItems",
                "description": "s",
                "parameters": [help_query],
            }
        },
    }
    document = {"openapi": "3.0.0", "paths": paths}
    config = {"spec": "./m.json", "base_url": "http://x", **setting}
    if isinstance(outcome, list):
        cli = await openapi_cli(config, document)
        assert [leaf.name for leaf in cli.spec.subcommands] == outcome
        return
    with pytest.raises(OpenAPISpecError) as caught:
        await openapi_cli(config, document)
    assert str(caught.value) == outcome


@pytest.mark.asyncio
async def test_a_path_without_its_document_is_refused():
    with pytest.raises(OpenAPISpecError) as caught:
        await openapi_cli({"spec": "./items.yaml", "base_url": "http://x"})
    assert str(caught.value) == (
        "spec './items.yaml' is not an http(s) URL; pass the parsed document"
    )


@pytest.mark.asyncio
async def test_a_spec_that_cannot_be_fetched_is_refused():
    async with served_openapi() as fake:
        with pytest.raises(OpenAPISpecError) as caught:
            await openapi_cli(
                {"spec": f"{fake.url}/gone/missing", "base_url": fake.url}
            )
    assert str(caught.value) == (
        'cannot read the spec: HTTP 404: {"error":"no such item"}'
    )


@pytest.mark.asyncio
async def test_a_spec_past_the_cap_is_refused():
    async with served_openapi() as fake:
        with pytest.raises(OpenAPISpecError) as caught:
            await openapi_cli(
                {"spec": f"{fake.url}/items/huge", "base_url": fake.url}
            )
    assert str(caught.value) == "cannot read the spec: response too large"


def test_a_large_schema_is_cut_in_help():
    spec = copy.deepcopy(SPEC)
    form = spec["paths"]["/items/{id}"]["put"]["requestBody"]["content"][
        "application/x-www-form-urlencoded"
    ]
    form["schema"]["properties"]["metadata"]["properties"] = {
        "note": {"type": "string", "description": "n" * 20000}
    }
    leaf = next(
        leaf
        for leaf in build_cli(build_source(spec)).spec.subcommands
        if leaf.name == "replace-item"
    )
    assert "JSON options (schema, cut at 16384 of " in leaf.epilog
    assert len(leaf.epilog) < 16384 + 200
