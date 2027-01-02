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

import asyncio
import base64
import copy
import json
import os
from collections.abc import Mapping
from dataclasses import replace
from pathlib import Path
from types import MappingProxyType
from unittest.mock import patch

import pytest
from jsonschema import Draft202012Validator
from mcp import types
from referencing import Registry

from mirage import tools
from mirage.commands.cli.functions import functions_cli
from mirage.commands.cli.mcp.build import build_cli, mcp_cli
from mirage.commands.cli.mcp.types import MCPSource, MCPTool
from mirage.commands.cli.openapi import build_cli as openapi_cli_of
from mirage.commands.cli.openapi import openapi_cli
from mirage.commands.cli.specs import cli_spec_for, known_cli_names
from mirage.commands.cli.types import CLI, CLIHandler
from mirage.commands.cli.walk import parse_leaf, walk
from mirage.commands.spec.flag_view import FlagView
from mirage.commands.spec.types import Argument, CommandSpec
from mirage.commands.types import Context
from mirage.core.api.base import ConfigClient
from mirage.core.openapi.spec import build_source
from mirage.execution.line.types import LineState
from mirage.io import IOResult
from mirage.policy.base import Policy
from mirage.policy.types import (
    Ask,
    CommandContext,
    CommandResultContext,
    Deny,
    ExecuteResultContext,
    RouteContext,
)
from mirage.runtime.errors import FunctionError
from mirage.runtime.js.quickjs import QUICKJS_HOME_ENV, QuickJsRuntime
from mirage.runtime.python.monty import MontyRuntime
from mirage.runtime.types import CodeMode, CodeRuntime, ScriptSource
from mirage.types import JsonValue, MountMode, PathSpec
from mirage.vfs.ram import RAMVFS
from mirage.workspace import Workspace
from mirage.workspace.tools.functions import (
    WORDS_KEY,
    CompiledTools,
    bound_functions,
    call_function,
    compiled_tools,
    functions_of,
    mcp_text,
)
from mirage.workspace.tools.registry import ToolRegistry
from mirage.workspace.tools.search.code_mode import definitions, listing
from mirage.workspace.tools.types import CLIInstall, CLIInvocation, CLIShell
from tests.fixtures.mcp_server import TOKEN, TOOLS, served_mcp
from tests.fixtures.openapi_server import PICTURE, served_openapi
from tests.fixtures.openapi_server import SPEC as OPENAPI_SPEC


async def acknowledge(
    client: ConfigClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[bytes | None, IOResult]:
    flags = FlagView(ctx.flags, ctx.spec)
    if texts[0] == "INC-0":
        return None, IOResult(exit_code=1, stderr=b"ack: no such incident\n")
    if flags.as_bool("quiet"):
        return b"", IOResult()
    line = f"acknowledged {texts[0]} by {flags.as_str('by')}\n"
    return line.encode(), IOResult()


async def listed(
    client: ConfigClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[bytes, IOResult]:
    rows = b'[{"id": "INC-1", "open": true}, {"id": "INC-2", "open": false}]\n'
    return rows, IOResult()


PAGER = CLI(
    spec=CommandSpec(
        name="pager",
        subcommands=(
            CommandSpec(
                name="ack",
                description="Acknowledge an incident.",
                arguments=(
                    Argument("INCIDENT_ID", help="The incident."),
                    Argument("--by", required=True, help="Who acknowledges."),
                    Argument("--quiet", action="store_true"),
                    Argument("--label", action="append"),
                    Argument("--retries", type="int"),
                    Argument("--page", action="store_true"),
                    Argument("--no-page", action="store_true"),
                ),
            ),
            CommandSpec(name="list", description="List incidents."),
            CommandSpec(
                name="raw",
                arguments=(
                    Argument("-v", action="count"),
                    Argument("words", nargs="*"),
                ),
            ),
        ),
    ),
    handlers={
        "ack": CLIHandler(fn=acknowledge, write=True),
        "list": CLIHandler(fn=listed),
        "raw": CLIHandler(fn=listed),
    },
)

ITEMS = build_cli(
    MCPSource(
        title="Items",
        tools=(
            MCPTool(
                name="add_item",
                description="Add one item.",
                input_schema={
                    "type": "object",
                    "properties": {
                        "name": {"type": "string"},
                        "count": {"type": "integer"},
                        "urgent": {"type": "boolean"},
                        "tags": {"type": "array", "items": {"type": "string"}},
                        "meta": {"type": "object"},
                    },
                    "required": ["name"],
                },
                annotations={},
            ),
            MCPTool(
                name="any_of",
                description="Takes a composed schema.",
                input_schema={"anyOf": [{"type": "object"}]},
                annotations={},
            ),
        ),
    )
)


def test_a_cli_function_follows_its_install_and_an_mcp_tool_keeps_its_name() -> (
    None
):
    assert [f.name for f in functions_of(CLIInstall("pager-eng", PAGER))] == [
        "mcp__pager_eng__ack",
        "mcp__pager_eng__list",
        "mcp__pager_eng__raw",
    ]
    assert [f.name for f in functions_of(CLIInstall("items", ITEMS))] == [
        "add_item",
        "any_of",
    ]


@pytest.mark.asyncio
async def test_compilation_tracks_live_registrations_including_rollback() -> (
    None
):
    registry = ToolRegistry()
    pager = registry.install("a_b", PAGER, mcp=True)
    view = registry.for_call(pager)
    name = "mcp__a_b__ack"
    initial = compiled_tools(registry)
    assert compiled_tools(view) is initial
    assert initial.resolve("mcp") is compiled_tools(registry).resolve("mcp")
    assert initial.resolve("mcp")[name] is initial.resolve("code")[name]

    def reject() -> None:
        assert compiled_tools(view).resolve()[name].words[0] == "a-b"
        raise ValueError("rejected")

    try:
        with pytest.raises(ValueError, match="rejected"):
            await registry.extend({"a-b": {"spec": PAGER}}, reject)
        assert compiled_tools(view).resolve()[name].owner is pager.activity
        second = registry.install("a-b", PAGER, mcp=True)
        both = compiled_tools(registry).resolve("mcp")
        assert both[name].owner is second.activity
        assert both[f"{name}__2"].owner is pager.activity
        await registry.uninstall("a-b")
        assert (
            compiled_tools(view).resolve("mcp")[name].owner is pager.activity
        )
        assert f"{name}__2" not in compiled_tools(registry).resolve("mcp")
    finally:
        await registry.close()
    assert not compiled_tools(view).operations


@pytest.mark.asyncio
async def test_named_calls_only_check_the_selected_registration() -> None:
    ws = Workspace({})
    try:
        ws.register_cli("pager", PAGER, mcp=True)
        ws.register_cli("other", PAGER, mcp=True)
        name = "mcp__pager__list"
        selected = ws.tools.mcp[name]
        registry = ws.registry.tools
        with patch.object(
            registry, "registration", wraps=registry.registration
        ) as lookup:
            assert "INC-1" in (await selected.execute({})).text
            assert "INC-1" in (await ws.tools.call(name, {})).text
            assert {call.args[0] for call in lookup.call_args_list} == {
                "pager"
            }
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_retained_mcp_handle_after_session_close_is_unavailable() -> (
    None
):
    ws = Workspace({})
    try:
        ws.register_cli("pager", PAGER, mcp=True)
        session = await ws.session("reader")
        name = "mcp__pager__list"
        handle = session.tools.mcp[name]
        await ws.close_session("reader")
        result = await handle.execute({})
        assert result.is_error and result.text == f"{name}: tool unavailable"
        assert not session.tool_functions("mcp")
        assert "INC-1" in (await ws.tools.call(name, {})).text
    finally:
        await ws.close()


def test_only_mcp_reserves_the_full_server_namespace() -> None:
    names = ("doctor", "vfs_read", "vfs_custom", "explain", "vfs")
    source = MCPSource(
        "Vendor",
        tuple(MCPTool(name, name, {"type": "object"}, {}) for name in names),
    )
    installs = {"vendor": CLIInstall("vendor", build_cli(source), mcp=True)}
    compiled = CompiledTools(installs)
    direct = compiled.resolve("mcp")
    assert set(direct) == {
        "mcp__vendor__doctor",
        "mcp__vendor__vfs_read",
        "mcp__vendor__vfs_custom",
        "explain",
        "vfs",
    }
    assert set(compiled.resolve("code")) == set(names)


def test_discovery_binds_the_source_independently_of_the_command() -> None:
    for cli in (PAGER, ITEMS, openapi_cli_of(build_source(OPENAPI_SPEC))):
        first = CLIInstall("one", cli, source_name="catalog")
        second = CLIInstall("two", cli, source_name="catalog")
        original = functions_of(first)
        renamed = functions_of(second)
        assert original
        assert [fn.name for fn in original] == [fn.name for fn in renamed]
        for install, operations in ((first, original), (second, renamed)):
            for fn in operations:
                assert fn.source_name == "catalog"
                assert fn.words[0] == install.name
                assert fn.owner is install.activity


@pytest.mark.asyncio
async def test_registered_result_schemas_keep_static_effects_and_identity() -> (
    None
):
    schema: dict[str, JsonValue] = {
        "type": "object",
        "properties": {"id": {"type": "integer"}},
    }
    cli = CLI(
        spec=PAGER.spec,
        handlers={
            "ack": CLIHandler(
                fn=acknowledge, write=True, output_schema=schema
            ),
            "list": CLIHandler(fn=listed, output_schema=schema),
            "raw": CLIHandler(
                fn=listed, write_when=("-v",), output_schema=schema
            ),
        },
    )
    pager = CLIInstall("pager", cli)
    tools = tuple(
        MCPTool(
            name=name,
            description="List items.",
            input_schema={"type": "object"},
            annotations=annotations,
            definition={
                "outputSchema": schema,
                "annotations": dict(annotations),
            },
        )
        for name, annotations in (
            ("inspect_items", {"readOnlyHint": True}),
            ("unset", {}),
            ("ambiguous", {"readOnlyHint": True, "destructiveHint": True}),
        )
    )
    remote = CLIInstall("server", build_cli(MCPSource("Items", tools)))
    table = CompiledTools({"pager": pager, "server": remote}).resolve()
    assert all(fn.output_schema == schema for fn in table.values())
    assert {name for name, fn in table.items() if fn.read_only} == {
        "mcp__pager__list",
        "inspect_items",
    }
    assert table["mcp__pager__list"].kind == "cli"
    assert table["mcp__pager__list"].owner is pager.activity
    assert table["inspect_items"].kind == "mcp"
    assert table["inspect_items"].owner is remote.activity
    entries = {
        str(row["name"]): row
        for row in listing(table)
        if isinstance(row, dict)
    }
    assert entries["mcp__pager__list"]["outputSchema"] == schema
    assert entries["mcp__pager__list"]["annotations"] == {"readOnlyHint": True}
    for name in ("mcp__pager__ack", "mcp__pager__raw"):
        assert entries[name]["outputSchema"] == schema
        assert entries[name]["annotations"] == {"readOnlyHint": False}
    assert entries["ambiguous"]["annotations"] == {
        "readOnlyHint": False,
        "destructiveHint": True,
    }
    assert tools[-1].annotations["readOnlyHint"] is True
    ws = Workspace({})
    try:
        ws.register_cli("pager", cli)
        for verb in ("list", "raw", "ack"):
            (match,) = await ws.tools.search(
                f"pager {verb}", cli=True, limit=1
            )
            assert match["outputSchema"] == schema
            assert match["readOnlyHint"] is (verb == "list")
        agent = await ws.session(
            "agent", profile={"commands": {"pager": "deny"}}
        )
        assert await agent.tools.search("pager") == []
    finally:
        await ws.close()


def test_a_specs_options_and_operands_are_one_objects_properties() -> None:
    ack = functions_of(CLIInstall("pager", PAGER))[0]
    assert ack.description == "Acknowledge an incident."
    assert ack.input_schema == {
        "type": "object",
        "properties": {
            "incident_id": {"type": "string", "description": "The incident."},
            "by": {"type": "string", "description": "Who acknowledges."},
            "quiet": {"type": "boolean"},
            "label": {"type": "array", "items": {"type": "string"}},
            "retries": {"type": "integer"},
            "page": {"type": "boolean"},
        },
        "required": ["incident_id", "by"],
    }


def test_an_object_is_spelled_as_the_line_its_subcommand_takes() -> None:
    ack, _, raw = functions_of(CLIInstall("pager", PAGER))
    assert (
        ack.line(
            {
                "incident_id": "-INC 1",
                "by": "sam's",
                "quiet": True,
                "label": ["a", "b"],
                "retries": 3,
                "page": False,
            }
        )
        == "pager ack --quiet '--by=sam'\"'\"'s' --label=a --label=b "
        "--retries=3 --no-page -- '-INC 1'"
    )
    assert (
        ack.line({"incident_id": "INC-1", "by": "sam", "quiet": False})
        == "pager ack --by=sam -- INC-1"
    )
    with pytest.raises(ValueError, match="unknown argument: nope"):
        ack.line({"nope": 1})
    assert ack.line({"by": 7, "incident_id": "x"}) == "pager ack --by=7 -- x"
    with pytest.raises(ValueError, match="--by: expected a string"):
        ack.line({"by": {}, "incident_id": "x"})
    assert isinstance(raw.input_schema["properties"], dict)
    assert "args" in raw.input_schema["properties"]
    assert raw.line({"args": ["-vv", "a b"]}) == "pager raw -vv 'a b'"
    assert raw.line({}) == "pager raw"
    invalid_inputs: tuple[dict[str, JsonValue], ...] = (
        {"args": None},
        {"args": "x"},
        {"args": ["a", 2]},
        {"argv": []},
    )
    for invalid in invalid_inputs:
        with pytest.raises(ValueError, match="takes args, a list of strings"):
            raw.line(invalid)


def test_an_option_that_spells_its_boolean_out_is_one_boolean_property() -> (
    None
):
    drafts = CLI(
        spec=CommandSpec(
            name="pr",
            arguments=(
                Argument(
                    "-d",
                    "--draft",
                    nargs="?",
                    attached_only=True,
                    short_value=False,
                    choices=("true", "false"),
                ),
                Argument("--state"),
            ),
        ),
        handlers={"": CLIHandler(fn=listed)},
    )
    (listing,) = functions_of(CLIInstall("pr", drafts))
    assert listing.input_schema == {
        "type": "object",
        "properties": {
            "draft": {"type": "boolean"},
            "state": {"type": "string"},
        },
    }
    assert (
        listing.line({"draft": False, "state": "open"})
        == "pr --draft=false --state=open"
    )
    assert listing.line({"draft": True}) == "pr --draft=true"
    with pytest.raises(ValueError, match="--draft: expected true or false"):
        listing.line({"draft": "no"})


@pytest.mark.asyncio
async def test_a_tool_runs_in_the_directory_its_cli_has_an_option_for() -> (
    None
):
    ws = Workspace(
        {"/repo": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )

    async def call(name: str, given: dict[str, JsonValue]) -> tuple[str, bool]:
        result = await ws.tools.call(name, given)
        return result.text, result.is_error

    try:
        ws.register_cli("git", cli_spec_for("git"), None, mcp=True)
        ws.register_cli("hf", cli_spec_for("hf"), {"token": "x"}, mcp=True)
        made = await ws.shell(
            "mkdir /repo/app; cd /repo/app; git init -q; echo a > a; git add a"
        )
        assert await made.stderr_str() == ""
        directory = "/repo/app"
        await ws.shell("cd /")
        assert await call("mcp__git__status", {}) == (
            "fatal: not a git repository (or any of the parent directories): "
            ".git",
            True,
        )
        short: dict[str, JsonValue] = {
            "args": ["--short"],
            "directory": directory,
        }
        assert await call("mcp__git__status", short) == ("A  a", False)
        text, _ = await call(
            "mcp__git__commit", {"message": "one", "directory": directory}
        )
        assert "] one" in text
        _, failed = await call("mcp__git__status", {"directory": [directory]})
        assert failed
        log = (
            'await mcp__git__log(args=["--format=%s"], '
            f'directory="{directory}")'
        )
        program = f'print(({log})["content"][0]["text"])'
        assert (await ws.tools.code_execute("monty", program)).text == "one\n"
        others = [
            tool
            for name, tool in ws.tools.mcp.items()
            if not name.startswith("mcp__git__")
        ]
        assert others
        for tool in others:
            assert "directory" not in tool.input_schema.get("properties", {})
    finally:
        await ws.close()


def test_an_option_that_takes_an_optional_value_keeps_its_words() -> None:
    pretty = CLI(
        spec=CommandSpec(
            name="log",
            arguments=(Argument("--pretty", nargs="?", attached_only=True),),
        ),
        handlers={"": CLIHandler(fn=listed)},
    )
    (log,) = functions_of(CLIInstall("log", pretty))
    assert log.line({"args": ["--pretty=oneline"]}) == "log --pretty=oneline"


AS_JSON = Argument("--json", action="store_true")
TENANTS = CLI(
    spec=CommandSpec(
        name="pager",
        arguments=(
            Argument("--tenant", required=True, help="The tenant."),
            AS_JSON,
        ),
        subcommands=(
            CommandSpec(
                name="incident",
                arguments=(Argument("--region"),),
                subcommands=(
                    CommandSpec(
                        name="list",
                        description="List incidents.",
                        arguments=(AS_JSON, Argument("--limit", type="int")),
                    ),
                ),
            ),
        ),
    ),
    handlers={"incident list": CLIHandler(fn=listed)},
)


def test_a_parent_commands_options_are_properties_after_its_own_word() -> None:
    (listing,) = functions_of(CLIInstall("pager", TENANTS))
    assert listing.input_schema == {
        "type": "object",
        "properties": {
            "json": {"type": "boolean"},
            "limit": {"type": "integer"},
            "region": {"type": "string"},
            "tenant": {"type": "string", "description": "The tenant."},
        },
        "required": ["tenant"],
    }
    given: dict[str, JsonValue] = {
        "tenant": "acme",
        "region": "eu",
        "json": True,
        "limit": 2,
    }
    assert listing.line(given) == (
        "pager --tenant=acme incident --region=eu list --json --limit=2"
    )
    with pytest.raises(ValueError, match="unknown argument: nope"):
        listing.line({"tenant": "acme", "nope": 1})
    argv = [
        "--tenant=acme",
        "incident",
        "--region=eu",
        "list",
        "--json",
        "--limit=2",
    ]
    walked = walk("pager", TENANTS.spec, argv)
    assert walked.leaf is not None
    parsed = parse_leaf(TENANTS, walked, "/", "pager incident list")
    assert not (
        parsed.option_error_kinds
        + parsed.missing_required_options
        + parsed.missing_required_operands
    )
    plain = functions_of(CLIInstall("pager", PAGER))
    assert [function.opening for function in plain] == [None, None, None]


def _sample(schema: Mapping[str, JsonValue]) -> JsonValue:
    choices = schema.get("enum")
    if isinstance(choices, list):
        return choices[0]
    kind = schema.get("type")
    if kind == "array":
        items = schema.get("items")
        return [_sample(items if isinstance(items, dict) else {})]
    samples: dict[str, JsonValue] = {
        "boolean": True,
        "integer": 2,
        "number": 1.5,
    }
    return samples.get(str(kind), "x")


@pytest.mark.parametrize("head", known_cli_names())
def test_every_property_of_a_bundled_cli_spells_a_line_its_parser_takes(
    head: str,
) -> None:
    cli = cli_spec_for(head)
    for function in functions_of(CLIInstall(head, cli)):
        properties = function.input_schema.get("properties")
        assert isinstance(properties, dict)
        if list(properties) == [WORDS_KEY]:
            continue
        given = {
            key: _sample(schema)
            for key, schema in properties.items()
            if isinstance(schema, dict)
        }
        walked = walk(
            head, cli.spec, [*function.words[1:], *function.lower(given)]
        )
        assert walked.leaf is not None, function.name
        parsed = parse_leaf(cli, walked, "/", " ".join(function.words))
        refused = (
            parsed.option_error_kinds
            + parsed.missing_required_options
            + parsed.missing_required_operands
        )
        assert not refused, (function.name, function.line(given))


def test_an_mcp_tool_takes_its_own_arguments_as_options_or_one_json_object() -> (
    None
):
    add, composed = functions_of(CLIInstall("items", ITEMS))
    assert isinstance(ITEMS.source, MCPSource)
    assert add.input_schema is ITEMS.source.tools[0].input_schema
    assert (
        add.line(
            {
                "name": "pear",
                "count": 2,
                "urgent": False,
                "tags": ["x", "y"],
                "meta": {"a": 1},
            }
        )
        == "items add-item --name=pear --count=2 --no-urgent --tags=x "
        "--tags=y '--meta={\"a\":1}'"
    )
    assert (
        add.line({"name": "pear", "tags": [], "meta": None, "count": None})
        == "items add-item --name=pear --no-tags --meta=null"
    )
    assert (
        composed.line({"a": [1, "two"]}) == 'items any-of \'{"a":[1,"two"]}\''
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("shell", [True, False])
@pytest.mark.parametrize("batch", [True, False])
async def test_one_registration_serves_the_shell_search_and_calls(
    shell: bool,
    batch: bool,
) -> None:
    async with served_mcp() as mcp, served_openapi() as api:
        ws = Workspace(
            {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
        )
        try:
            fruit = mcp.bearer_config()
            catalog = {"spec": api.spec_url, "base_url": api.url}
            if batch:
                await ws.add_tools(
                    {
                        "fruit": {
                            "source": {"mcp": mcp.url},
                            "config": {"auth": fruit["auth"]},
                            "interfaces": {"cli": "market"},
                        },
                        "catalog": {
                            "source": {"openapi": api.spec_url},
                            "config": {"base_url": api.url},
                            "interfaces": {"cli": shell, "mcp": True},
                        },
                    }
                )
            else:
                await ws.register_mcp("fruit", fruit, cli="market")
                ws.register_cli(
                    "catalog",
                    await openapi_cli(catalog),
                    catalog,
                    mcp=True,
                    shell=shell,
                )
            assert ("catalog" in ws.clis()) is shell
            assert (
                await ws.shell("market list-items")
            ).stdout == b"apple\nbanana\n"
            direct = ws.tools.mcp
            fruit_list = direct["list_items"]
            assert fruit_list.name == "list_items"
            assert fruit_list.definition is not None
            assert fruit_list.definition["annotations"] == {
                "readOnlyHint": True
            }
            listed = await fruit_list.execute({})
            assert listed.mcp is not None
            assert listed.mcp["content"] == [
                {"type": "text", "text": "apple\nbanana"}
            ]
            items = direct["mcp__catalog__list_items"]
            assert isinstance(items.input_schema["properties"], dict)
            assert "limit" in items.input_schema["properties"]
            reply = await items.execute({"limit": 3})
            assert json.loads(reply.text)["query"] == "limit=3"
            result = await ws.tools.code_execute(
                "monty",
                """
import json

matches = await tool_search(query="list items")
names = [hit["name"] for hit in matches["tools"]]
print("mcp__catalog__list_items" in names, "mcp__fruit__list_items" in names)
rows = await mcp__fruit__list_items()
count = sum(len(block["text"].splitlines()) for block in rows["content"])
reply = await mcp__catalog__list_items(limit=count)
print(json.loads(reply["content"][0]["text"])["query"])
""",
            )
            assert result.text == "True True\nlimit=2\n"
            await ws.remove_tool("fruit")
            assert "list_items" not in ws.tools.mcp
            assert "market" not in ws.clis()
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_native_tools_keep_their_metadata_and_results_without_a_cli() -> (
    None
):
    echo = types.Tool(name="items-echo", input_schema={"type": "object"})
    async with served_mcp([*TOOLS, echo]) as mcp:
        ws = Workspace(
            {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
        )
        try:
            await ws.register_mcp("fruit", mcp.bearer_config())
            assert "fruit" not in ws.clis()
            assert (await ws.shell("fruit list-items")).exit_code == 127
            assert mcp.started == []
            direct = ws.tools.mcp
            assert "list_items" in direct
            assert "items-echo" in direct
            assert "mcp__fruit__list_items" not in direct
            failed = await direct["fail_always"].execute({"quiet": True})
            assert failed.is_error and failed.mcp is not None
            assert failed.mcp["isError"] is True
            assert failed.mcp["content"] == []
            result = await ws.tools.code_execute(
                "monty",
                """
hit = (await tool_search(query="list_items", limit=1))["tools"][0]
print(hit["name"], hit["annotations"]["readOnlyHint"])
print((await mcp__fruit__list_items())["content"][0]["text"])
print((await tool_search(query="items-echo", limit=1))["tools"][0]["name"])
print((await mcp__fruit__items_echo(item="pear"))["content"][0]["text"])
failed = await mcp__fruit__fail_always(quiet=True)
print(failed["isError"], failed["content"])
""",
            )
            assert result.text == (
                "mcp__fruit__list_items True\napple\nbanana\nmcp__fruit__items_echo\n"
                '{"item": "pear"}\nTrue []\n'
            )
            assert mcp.started == [
                "fail_always",
                "list_items",
                "items-echo",
                "fail_always",
            ]
            with pytest.raises(ValueError, match="already installed"):
                ws.register_cli("fruit", PAGER)
            await ws.remove_tool("fruit")
            assert "list_items" not in ws.tools.mcp
            assert (await direct["list_items"].execute({})).is_error
        finally:
            await ws.close()


@pytest.mark.parametrize(
    "runtime",
    ["monty", pytest.param("quickjs", marks=pytest.mark.runtime_assets)],
)
@pytest.mark.asyncio
async def test_named_mcp_source_is_callable_without_direct_mcp(
    runtime: CodeRuntime,
) -> None:
    js = runtime == "quickjs"
    if (
        js
        and not (
            Path(os.environ.get(QUICKJS_HOME_ENV, "")) / "qjs-wasi.wasm"
        ).is_file()
    ):
        pytest.skip(f"{QUICKJS_HOME_ENV} does not contain qjs-wasi.wasm")
    async with served_mcp() as mcp:
        ws = Workspace(
            {"/": RAMVFS()},
            mode=MountMode.EXEC,
            machines=[QuickJsRuntime() if js else MontyRuntime()],
        )
        try:
            await ws.add_tools(
                {
                    "fruit": {
                        "source": {"mcp": mcp.url},
                        "config": {"auth": mcp.bearer_config()["auth"]},
                        "interfaces": {"cli": True, "mcp": False},
                    }
                }
            )
            assert not ws.tools.mcp
            assert (
                await ws.shell("fruit list-items")
            ).stdout == b"apple\nbanana\n"
            code = (
                """
const [hit] = (await tools.tool_search({query: 'list_items', limit: 1})).tools
text(hit.name)
text((await tools[hit.name]()).content[0].text)
"""
                if js
                else """
hit = (await tool_search(query="list_items", limit=1))["tools"][0]
print(hit["name"])
print((await tools[hit["name"]]())["content"][0]["text"])
"""
            )
            result = await ws.tools.code_execute(runtime, code)
            assert result.text == "mcp__fruit__list_items\napple\nbanana\n"
            assert mcp.started == ["list_items", "list_items"]
        finally:
            await ws.close()


@pytest.mark.runtime_assets
@pytest.mark.asyncio
async def test_quickjs_discovers_qualified_names_while_another_call_waits() -> (
    None
):
    if not (
        Path(os.environ.get(QUICKJS_HOME_ENV, "")) / "qjs-wasi.wasm"
    ).is_file():
        pytest.skip(f"{QUICKJS_HOME_ENV} does not contain qjs-wasi.wasm")
    echo = types.Tool(name="items-echo", input_schema={"type": "object"})
    async with served_mcp([*TOOLS, echo]) as mcp:
        ws = Workspace(
            {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[QuickJsRuntime()]
        )
        try:
            await ws.add_tools(
                {
                    "fruit": tools.MCPTool(
                        mcp.url,
                        auth={"type": "bearer", "token": TOKEN},
                        interfaces={"cli": "market"},
                    ),
                }
            )
            (hit,) = await ws.tools.search("list_items", limit=1)
            assert hit["source"] == "fruit"
            assert hit["cli"] == "market list-items"
            assert hit["code_mode"] == {"quickjs": "mcp__fruit__list_items"}
            async with asyncio.timeout(15):
                result = await ws.tools.code_execute(
                    "quickjs",
                    """
const [hit] = (await tools.tool_search({query: 'items-echo', limit: 1})).tools
text(hit.name)
text(ALL_TOOLS.find(t => t.name === hit.name).description === hit.description)
const blocked = tools.mcp__fruit__wait_forever()
const batch = Promise.all([
  tools.mcp__fruit__list_items(),
  tools[hit.name]({item: 'pear'}),
])
const [items, echo] = await Promise.race([blocked, batch])
store('items', items.content[0].text)
text(JSON.parse(echo.content[0].text).item)
exit()
""",
                )
            assert result.text == "mcp__fruit__items_echo\ntrue\npear\n"
            assert sorted(mcp.started) == [
                "items-echo",
                "list_items",
                "wait_forever",
            ]
            loaded = await ws.tools.code_execute(
                "quickjs", "text(load('items'))"
            )
            assert loaded.text == "apple\nbanana\n"
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_native_results_in_claude_code_mode() -> None:
    echo = types.Tool(name="echo_structured", input_schema={"type": "object"})
    async with served_mcp([*TOOLS, echo]) as mcp:
        ws = Workspace(
            {},
            mode=MountMode.EXEC,
            machines=[MontyRuntime()],
            code_mode="claude_code",
        )
        try:
            await ws.register_mcp("fruit", mcp.bearer_config())
            code = ws.tools.code_tool()
            assert code is not None
            assert "- list_items(" in code.description
            assert "mcp__fruit__list_items" not in code.description
            (hit,) = await ws.tools.search("list_items", limit=1)
            assert hit["code_mode"] == {"monty": "list_items"}
            direct = await ws.tools.mcp["echo_structured"].execute(
                {"count": 2}
            )
            assert direct.text == '{"count":2}'
            assert direct.mcp is not None
            assert direct.mcp["structuredContent"] == {"count": 2}
            result = await ws.tools.code_execute(
                "monty",
                """
print((await echo_structured(count=2))["count"])
print((await echo_args(item="pear"))["item"])
try:
    await fail_always()
except RuntimeError as error:
    print("failed:", error)
""",
            )
            assert result.text == "2\npear\nfailed: boom\n"
            bare = await ws.tools.code_execute(
                "monty",
                "try:\n    ALL_TOOLS\nexcept NameError:\n    print('none')",
            )
            assert bare.text == "none\n"
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_codex_monty_takes_codex_names_and_lists_all_tools() -> None:
    async with served_mcp() as mcp:
        ws = Workspace({}, mode=MountMode.EXEC, machines=[MontyRuntime()])
        try:
            await ws.register_mcp("fruit", mcp.bearer_config())
            agent = await ws.session(
                "agent", profile={"commands": {"fruit": {"add_item": "deny"}}}
            )
            code = agent.tools.code_tool()
            assert code is not None
            assert "- fruit — " in code.description
            assert "mcp__fruit__list_items" not in code.description
            result = await agent.tools.code_execute(
                "monty",
                """
names = [tool["name"] for tool in ALL_TOOLS]
print(names == sorted(names), "mcp__fruit__list_items" in names)
print("mcp__fruit__add_item" in names, "mcp__fruit__echo_args" in names)
hit = (await tool_search(query="list_items", limit=1))["tools"][0]
listed = [tool for tool in ALL_TOOLS if tool["name"] == hit["name"]]
print(hit["name"], listed == [hit], "inputSchema" in hit)
print((await mcp__fruit__list_items())["content"][0]["text"])
try:
    await list_items()
except NameError:
    print("no bare name")
""",
            )
            assert result.text == (
                "True True\nFalse True\nmcp__fruit__list_items True True\n"
                "apple\nbanana\nno bare name\n"
            )
        finally:
            await ws.close()


PAGED: dict[str, JsonValue] = {
    "type": "object",
    "properties": {"limit": {"type": "integer", "default": 50}},
    "required": ["limit"],
}


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "schema",
    [
        {"type": "object", "$defs": {"Page": PAGED}, "$ref": "#/$defs/Page"},
        {"type": "object", "allOf": [PAGED]},
    ],
    ids=["behind a ref", "under allOf"],
)
async def test_a_function_leaves_out_a_required_argument_with_a_default(
    schema: dict[str, JsonValue],
) -> None:
    """A tool exposed with no shell command takes a call as its command
    would: a required property with a default, read through the schema's
    ``$ref`` or ``allOf``, may be left out for the server to fill."""
    page = types.Tool(name="page", input_schema=schema)
    async with served_mcp([*TOOLS, page]) as mcp:
        ws = Workspace({}, mode=MountMode.EXEC, machines=[MontyRuntime()])
        try:
            await ws.register_mcp("fruit", mcp.bearer_config())
            result = await ws.tools.code_execute(
                "monty",
                "r = await mcp__fruit__page()\n"
                'print(r["isError"], r["content"][0]["text"])',
            )
            assert result.text == "False {}\n"
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_relaxing_a_default_keeps_the_schemas_other_rules() -> None:
    """Only ``required`` changes: a branch's ``minProperties`` still
    holds, a ``$ref`` into the branch still resolves, and a target the
    root and a nested property share keeps its rule for the nested one."""
    bounded = types.Tool(
        name="bounded",
        input_schema={
            "type": "object",
            "allOf": [{**PAGED, "minProperties": 2}],
        },
    )
    linked = types.Tool(
        name="linked",
        input_schema={
            "type": "object",
            "allOf": [PAGED],
            "properties": {"other": {"$ref": "#/allOf/0/properties/limit"}},
        },
    )
    shared = types.Tool(
        name="shared",
        input_schema={
            "type": "object",
            "properties": {
                "limit": {"type": "integer", "default": 50},
                "child": {"$ref": "#/$defs/NeedsLimit"},
            },
            "allOf": [{"$ref": "#/$defs/NeedsLimit"}],
            "$defs": {"NeedsLimit": {"type": "object", "required": ["limit"]}},
        },
    )
    async with served_mcp([*TOOLS, bounded, linked, shared]) as mcp:
        ws = Workspace({}, mode=MountMode.EXEC, machines=[MontyRuntime()])
        try:
            await ws.register_mcp("fruit", mcp.bearer_config())
            result = await ws.tools.code_execute(
                "monty",
                "\n".join(
                    f'print((await mcp__fruit__{call})["isError"])'
                    for call in (
                        "bounded(limit=5)",
                        "bounded(limit=5, extra=1)",
                        "linked(limit=5, other=6)",
                        "linked()",
                        "shared(limit=5, child={})",
                        'shared(child={"limit": 1})',
                    )
                ),
            )
            assert result.text == "True\nFalse\nFalse\nFalse\nTrue\nFalse\n"
        finally:
            await ws.close()


class ReadOnlyPolicy(Policy):
    async def pre_command(self, ctx: CommandContext) -> Deny | None:
        return Deny("writes disabled") if ctx.write else None


@pytest.mark.asyncio
async def test_mcp_conflicting_hints_are_writes_on_every_interface() -> None:
    tool = types.Tool(
        name="replace_items",
        input_schema={"type": "object"},
        output_schema={
            "type": "object",
            "properties": {"id": {"type": "integer"}},
        },
        annotations=types.ToolAnnotations(
            read_only_hint=True, destructive_hint=True
        ),
    )
    async with served_mcp([tool]) as mcp:
        ws = Workspace({}, policies=[ReadOnlyPolicy()])
        try:
            await ws.register_mcp("fruit", mcp.bearer_config(), cli="market")
            (match,) = await ws.tools.search(tool.name)
            assert match["outputSchema"] == tool.output_schema
            assert match["readOnlyHint"] is False
            assert (await ws.tools.call(match["mcp"], {})).is_error
            assert (await ws.shell(match["cli"])).exit_code == 126
            assert mcp.started == []
        finally:
            await ws.close()


class NativePolicy(Policy):
    async def pre_execute(self, ctx: RouteContext) -> Ask | Deny | None:
        tool = ctx.commands[0].program[-1]
        if tool == "add_item":
            return Ask("approve write")
        if tool == "echo_args":
            return Deny("no echo")
        return None

    async def post_command(self, ctx: CommandResultContext) -> Deny | None:
        return Deny("private error") if ctx.stderr == "boom" else None

    async def post_execute(self, ctx: ExecuteResultContext) -> Deny | None:
        return Deny("private data") if b"apple" in ctx.output else None


@pytest.mark.asyncio
async def test_native_policy_gates_requests_and_replies() -> None:
    async with served_mcp() as mcp:
        ws = Workspace({}, policies=[NativePolicy()])
        try:
            await ws.register_mcp("fruit", mcp.bearer_config())
            tools = ws.tools.mcp
            for name in ("add_item", "echo_args", "fail_always", "list_items"):
                args = {"name": "pear"} if name == "add_item" else {}
                result = await tools[name].execute(args)
                assert result.is_error
                assert result.text == f"{name}: Permission denied"
            assert mcp.started == ["fail_always", "list_items"]
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_a_tools_error_is_its_lines_stderr() -> None:
    class NoErrors(Policy):
        async def post_execute(self, ctx: ExecuteResultContext) -> Deny | None:
            return Deny("private error") if ctx.stderr == b"boom" else None

    async with served_mcp() as mcp:
        ws = Workspace({}, policies=[NoErrors()])
        try:
            await ws.register_mcp("fruit", mcp.bearer_config())
            refused = await ws.tools.mcp["fail_always"].execute({})
            assert refused.text == "fail_always: Permission denied"
            shown = await ws.tools.mcp["list_items"].execute({})
            assert shown.text == "apple\nbanana"
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_native_transport_failure_keeps_the_tool_usable() -> None:
    async with served_mcp() as mcp:
        ws = Workspace({})
        try:
            await ws.register_mcp("fruit", mcp.bearer_config())
            tool = ws.tools.mcp["list_items"]
            mcp.down = True
            result = await tool.execute({})
            assert result.is_error
            assert result.text == "list_items: MCP call failed"
            mcp.down = False
            assert (await tool.execute({})).text == "apple\nbanana"
        finally:
            await ws.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("phase", ["queued", "replaced", "admitting"])
async def test_removed_tool_cannot_fall_through_to_a_mounted_cli(
    phase: str,
) -> None:
    started = asyncio.Event()
    release = asyncio.Event()

    class Hold(Policy):
        async def pre_execute(self, ctx: RouteContext) -> None:
            started.set()
            await release.wait()

    ws = Workspace({"/": RAMVFS()}, policies=[Hold()])
    ws.mount("/").register_commands([PAGER])
    ws.register_cli("pager", PAGER, mcp=True)
    hold = (
        None
        if phase == "admitting"
        else asyncio.ensure_future(ws.shell("echo first"))
    )
    try:
        async with asyncio.timeout(5):
            if hold is not None:
                await started.wait()
            pending = asyncio.ensure_future(
                ws.tools.mcp["mcp__pager__list"].execute({})
            )
            if hold is None:
                await started.wait()
            else:
                while not await ws.lines(state=LineState.WAITING):
                    await asyncio.sleep(0)
            await ws.unregister_cli("pager")
            if phase == "replaced":
                ws.register_cli("pager", PAGER)
            release.set()
            result = await pending
            assert result.is_error and "tool unavailable" in result.text
            assert not await ws.lines(state=LineState.WAITING)
            assert (await ws.shell("pager list")).exit_code == 0
    finally:
        release.set()
        if hold is not None:
            await hold
        await ws.close()


@pytest.mark.asyncio
async def test_code_callbacks_cannot_rebind_reused_specs() -> None:
    async with served_mcp() as mcp:
        ws = Workspace({})
        try:
            config = mcp.bearer_config()
            fruit = await mcp_cli(config)
            ws.register_cli("market", fruit, config)
            pager = ws.register_cli("pager", PAGER)
            view = ws.registry.tools.for_call(pager)
            session = await ws.session("agent")
            calls, catalog = bound_functions(
                ws.registry, session.state, session._cli_shell, python=True
            )
            assert catalog is not None and catalog()
            find = calls["tool_search"]
            assert await find({"query": "items"}) != {"tools": []}
            await ws.unregister_cli("market")
            assert await find({"query": "items"}) == {"tools": []}
            await ws.unregister_cli("pager")
            ws.register_cli("market", fruit, config, code_mode=False)
            ws.register_cli("pager", PAGER, code_mode=False)
            assert catalog() == []
            assert await find({"query": "pager"}) == {"tools": []}
            assert view.get("pager") is None
            assert view.get("market") is not None
            for name in ("mcp__market__list_items", "mcp__pager__list"):
                result = await calls[name]({})
                assert isinstance(result, dict) and result["isError"]
            assert mcp.started == []
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_hidden_cli_uses_policy_for_code_and_direct_tools() -> None:
    ws = Workspace({}, mode=MountMode.EXEC, machines=[MontyRuntime()])
    try:
        ws.register_cli("pager", PAGER, shell=False, mcp=True)
        session = await ws.session(
            "restricted",
            profile={
                "commands": {
                    "pager": {"ack": {"--by": {"values": {"sam": "deny"}}}}
                }
            },
        )
        assert "pager" not in ws.clis()
        for line in (
            "pager list",
            "command pager list",
            "/bin/pager list",
            "type pager",
            "which pager",
            "man pager",
        ):
            assert (await session.shell(line)).exit_code != 0, line
        direct = session.tools.mcp["mcp__pager__ack"]
        result = await direct.execute({"incident_id": "INC-1", "by": "kim"})
        assert result.text == "acknowledged INC-1 by kim"
        assert (
            await direct.execute({"incident_id": "INC-1", "by": "sam"})
        ).is_error
        await session.shell("pager() { echo shadow; }")
        program = await session.tools.code_execute(
            "monty",
            'accepted = await mcp__pager__ack(incident_id="INC-2", by="kim")\n'
            'print(accepted["content"][0]["text"])\n'
            'print((await mcp__pager__ack(incident_id="INC-2", by="sam"))["isError"])',
        )
        assert program.text.startswith("acknowledged INC-2 by kim\nTrue\n")
        assert (
            await (await session.shell("pager list")).stdout_str()
            == "shadow\n"
        )
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_structured_calls_validate_before_lowering_to_cli_words() -> (
    None
):
    async with served_openapi() as api:
        ws = Workspace({}, mode=MountMode.EXEC, machines=[MontyRuntime()])
        try:
            orders = functions_cli(
                "def quote(count: int) -> int:\n"
                '    "Price an order."\n'
                "    return count * 5\n"
            )
            ws.register_cli("orders", orders, mcp=True)
            ws.register_cli("pager", PAGER, mcp=True)
            config = {"spec": api.spec_url, "base_url": api.url}
            ws.register_cli(
                "catalog", await openapi_cli(config), config, mcp=True
            )
            direct = ws.tools.mcp
            quote = direct["mcp__orders__quote"]
            assert (await quote.execute({"count": 3})).text == "15"
            assert (await ws.shell("orders quote --count 3")).stdout == b"15\n"
            for args in ({"count": "3"}, {"count": True}, {"count": 1.5}, {}):
                assert (await quote.execute(args)).is_error
            assert (
                await direct["mcp__pager__ack"].execute(
                    {"incident_id": "i", "by": 7}
                )
            ).is_error
            assert (
                await direct["mcp__catalog__create_item"].execute(
                    {"name": "pear", "tags": [1]}
                )
            ).is_error
            program = await ws.tools.code_execute(
                "monty",
                'print((await mcp__orders__quote(count="3"))["isError"])\n'
                'print((await mcp__catalog__list_items(limit="3"))["isError"])\n'
                'print((await mcp__pager__raw(args=None))["isError"])',
            )
            assert program.text == "True\nTrue\nTrue\n"
            assert api.requests == []
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_python_set_parameters_accept_repeated_values() -> None:
    ws = Workspace({}, mode=MountMode.EXEC, machines=[MontyRuntime()])
    try:
        parcels = functions_cli(
            "def count(tags: set[str], groups: list[set[int]]) -> int:\n"
            '    "Count distinct values."\n'
            "    return len(tags) + len(groups[0])\n"
        )
        ws.register_cli("parcels", parcels, shell=False, mcp=True)
        count = ws.tools.mcp["mcp__parcels__count"]
        result = await count.execute({"tags": ["a", "a"], "groups": [[1, 1]]})
        assert result.text == "2"
        properties = count.input_schema["properties"]
        assert isinstance(properties, dict)
        assert properties["tags"] == {
            "type": "array",
            "items": {"type": "string"},
            "uniqueItems": True,
        }
        invalid = await count.execute({"tags": ["a"], "groups": [["1"]]})
        assert invalid.is_error
        program = await ws.tools.code_execute(
            "monty",
            'reply = await mcp__parcels__count(tags=["a", "a"], groups=[[1, 1]])\n'
            'print(reply["content"][0]["text"])',
        )
        assert program.text == "2\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_hidden_cli_exposes_only_selected_interfaces() -> None:
    ws = Workspace({}, mode=MountMode.EXEC, machines=[MontyRuntime()])
    try:
        script = CLI(
            spec=CommandSpec(name="hello"),
            script=ScriptSource("print('hi')", language="python"),
        )
        orders = functions_cli(
            "def quote(count: int) -> int:\n"
            '    "Price an order."\n'
            "    return count * 5\n"
        )
        ws.register_cli(
            "hello", script, shell=False, mcp=True, code_mode=False
        )
        ws.register_cli("orders", orders, shell=False)
        assert (await ws.shell("hello")).exit_code == 127
        assert (await ws.shell("orders quote --count 4")).exit_code == 127
        assert set(ws.tools.mcp) == {"mcp__hello__hello"}
        assert (
            await ws.tools.mcp["mcp__hello__hello"].execute({})
        ).text == "hi"
        result = await ws.tools.code_execute(
            "monty",
            'print((await tool_search(query="hello"))["tools"])\n'
            'print((await mcp__orders__quote(count=4))["content"][0]["text"])',
        )
        assert result.text == "[]\n20\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_hidden_cli_is_unavailable_in_a_nested_shell() -> None:
    name = "probe"

    async def probe(
        client: ConfigClient,
        paths: list[PathSpec],
        texts: list[str],
        ctx: Context,
    ) -> tuple[bytes, IOResult]:
        assert ctx.shell is not None
        inner = await ctx.shell(f"{name} --help")
        return str(inner.exit_code).encode(), IOResult()

    cli = CLI(spec=CommandSpec(name=name), handlers={"": CLIHandler(fn=probe)})
    ws = Workspace({})
    ws.register_cli(name, cli, code_mode=False, mcp=True, shell=False)
    try:
        direct = ws.tools.mcp["mcp__probe__probe"]
        assert (await direct.execute({})).text == "127"
        assert (await ws.shell("probe --help")).exit_code == 127
        await ws.unregister_cli(name)
        assert (await direct.execute({})).is_error
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_hidden_openapi_cli_keeps_argument_rules() -> None:
    async with served_openapi() as api:
        ws = Workspace({}, mode=MountMode.EXEC, machines=[MontyRuntime()])
        try:
            config = {"spec": api.spec_url, "base_url": api.url}
            ws.register_cli(
                "items",
                await openapi_cli(config),
                config,
                shell=False,
                mcp=True,
            )
            session = await ws.session(
                "restricted",
                profile={
                    "commands": {
                        "items": {
                            "create-item": {
                                "--name": {"values": {"admin": "deny"}}
                            }
                        }
                    }
                },
            )
            create = session.tools.mcp["mcp__items__create_item"]
            blocked = await create.execute({"name": "admin"})
            assert blocked.is_error and "Permission denied" in blocked.text
            result = await session.tools.code_execute(
                "monty",
                'print((await mcp__items__create_item(name="admin"))["isError"])',
            )
            assert result.text == "True\n"
            assert api.requests == []
            assert not (await create.execute({"name": "pear"})).is_error
            assert [json.loads(r["body"]) for r in api.requests] == [
                {"name": "pear"}
            ]
            assert (
                await session.shell("items create-item --name=pear")
            ).exit_code == 127
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_hidden_mcp_cli_keeps_argument_rules() -> None:
    async with served_mcp() as mcp:
        ws = Workspace({}, mode=MountMode.EXEC, machines=[MontyRuntime()])
        try:
            config = mcp.bearer_config()
            ws.register_cli(
                "market", await mcp_cli(config), config, shell=False, mcp=True
            )
            session = await ws.session(
                "restricted",
                profile={
                    "commands": {
                        "market": {
                            "add-item": {
                                "--name": {"values": {"pear": "deny"}}
                            },
                            "list-items": "deny",
                        }
                    }
                },
            )
            assert "list_items" not in session.tools.mcp
            direct = session.tools.mcp["add_item"]
            assert (
                await direct.execute({"name": "plum"})
            ).text == "added plum"
            blocked = await direct.execute({"name": "pear"})
            assert blocked.is_error and "Permission denied" in blocked.text
            result = await session.tools.code_execute(
                "monty",
                'fig = await mcp__market__add_item(name="fig")\n'
                'print(fig["content"][0]["text"])\n'
                'print((await mcp__market__add_item(name="pear"))["isError"])',
            )
            assert result.text == "added fig\nTrue\n"
            assert (
                await session.shell("market add-item --name=fig")
            ).exit_code == 127
            assert mcp.started == ["add_item", "add_item"]
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_native_calls_obey_cli_argument_rules() -> None:
    echo = types.Tool(
        name="echo_args",
        input_schema={
            "type": "object",
            "properties": {
                "itemId": {"type": "string"},
                "confirm": {"type": "boolean"},
            },
        },
    )
    async with served_mcp([echo]) as mcp:
        ws = Workspace({}, mode=MountMode.EXEC, machines=[MontyRuntime()])
        try:
            await ws.register_mcp("fruit", mcp.bearer_config(), cli="market")
            session = await ws.session(
                "restricted",
                profile={
                    "commands": {
                        "market": {
                            "echo-args": {
                                "--item-id": {"values": {"protected": "deny"}},
                                "--no-confirm": "deny",
                            }
                        }
                    }
                },
            )
            denied = await session.shell(
                "market echo-args --item-id=protected"
            )
            assert denied.exit_code != 0
            direct = session.tools.mcp["echo_args"]
            blocked = await direct.execute({"itemId": "protected", "extra": 1})
            assert blocked.is_error and "Permission denied" in blocked.text
            malformed = await direct.execute({"itemId": {"x": "protected"}})
            assert (
                malformed.is_error
                and "invalid MCP arguments" in malformed.text
            )
            result = await session.tools.code_execute(
                "monty",
                'print((await mcp__fruit__echo_args(itemId="protected"))["isError"])\n'
                'print((await mcp__fruit__echo_args(confirm=False))["isError"])',
            )
            assert result.text == "True\nTrue\n"
            assert mcp.started == []
            allowed = await direct.execute({"itemId": "other", "extra": 1})
            assert json.loads(allowed.text) == {"itemId": "other", "extra": 1}
            assert mcp.started == ["echo_args"]
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_a_denied_native_server_cannot_be_searched_or_called() -> None:
    async with served_mcp() as mcp:
        ws = Workspace(
            {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
        )
        try:
            await ws.register_mcp("fruit", mcp.bearer_config())
            session = await ws.session(
                "restricted", profile={"commands": {"fruit": "deny"}}
            )
            assert "list_items" not in session.tools.mcp
            result = await session.tools.code_execute(
                "monty",
                'print((await tool_search(query="list_items"))["tools"])',
            )
            assert result.text == "[]\n"
            denied = await session.tools.code_execute(
                "monty", "await mcp__fruit__list_items()"
            )
            assert denied.is_error and "NameError" in denied.text
            assert mcp.started == []
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_discovery_ranks_visible_operations_across_interfaces() -> None:
    tools = [
        types.Tool(name=name, input_schema={"type": "object"})
        for name in ("show_item", "list_items", "add_item")
    ]
    async with served_mcp(tools) as server:
        ws = Workspace({}, mode=MountMode.EXEC, machines=[MontyRuntime()])
        try:
            await ws.register_mcp(
                "fruit", server.bearer_config(), cli="market"
            )
            agent = await ws.session(
                "reader",
                profile={"commands": {"market": {"add-item": "deny"}}},
            )
            for query, names in (
                ("item", ["list_items", "show_item"]),
                ("fruit", ["list_items", "show_item"]),
                ("market list-items", ["list_items"]),
                ("list_items", ["list_items"]),
            ):
                cli = await agent.tools.search(query, cli=True)
                mcp = await agent.tools.search(query, mcp=True)
                code = await agent.tools.search(query, code_mode=True)
                assert [row["cli"] for row in cli] == [
                    "market " + name.replace("_", "-") for name in names
                ]
                assert [row["mcp"] for row in mcp] == names
                expected = ["mcp__fruit__" + name for name in names]
                assert [row["code_mode"]["monty"] for row in code] == expected
                result = await agent.tools.code_execute(
                    "monty",
                    f"hits = await tool_search(query={query!r})\n"
                    'print([hit["name"] for hit in hits["tools"]])',
                )
                assert result.text == f"{expected}\n"
            assert server.started == []
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_duplicate_names_stay_distinct_across_code_and_direct_mcp() -> (
    None
):
    async with served_mcp() as east, served_mcp() as west:
        ws = Workspace(
            {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
        )
        try:
            await ws.register_mcp(
                "east", east.bearer_config(), code_mode=False
            )
            await ws.register_mcp("west", west.bearer_config(), mcp=False)
            direct = ws.tools.mcp
            assert "list_items" not in direct
            assert "mcp__west__list_items" not in direct
            assert not (
                await direct["mcp__east__list_items"].execute({})
            ).is_error
            result = await ws.tools.code_execute(
                "monty",
                """
hits = (await tool_search(query="list_items"))["tools"]
print([hit["name"] for hit in hits])
print((await mcp__west__list_items())["content"][0]["text"])
""",
            )
            assert result.text == "['mcp__west__list_items']\napple\nbanana\n"
            assert east.started == west.started == ["list_items"]
        finally:
            await ws.close()


def test_an_openapi_operation_is_a_function_named_as_the_operation() -> None:
    functions = functions_of(
        CLIInstall("items", openapi_cli_of(build_source(OPENAPI_SPEC)))
    )
    assert [(one.name, one.words) for one in functions] == [
        ("mcp__items__list_items", ("items", "list-items")),
        ("mcp__items__create_item", ("items", "create-item")),
        ("mcp__items__replace_item", ("items", "replace-item")),
        ("mcp__items__upload", ("items", "upload")),
        ("mcp__items__set_avatar", ("items", "set-avatar")),
        ("mcp__items__put_blob", ("items", "put-blob")),
        ("mcp__items__list_pages", ("items", "list-pages")),
    ]
    create = functions[1]
    assert create.line({"name": "pear", "tags": ["a"]}) == (
        "items create-item --name=pear --tags=a"
    )


def test_a_null_for_a_defaulted_plain_flag_is_refused() -> None:
    """A plain flag cannot carry null, and left out it would send the
    default in its place, so a null for a property with a default is
    refused rather than read as the default."""
    document = {
        "openapi": "3.1.0",
        "info": {"title": "p", "version": "1"},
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
                            "schema": {
                                "type": ["integer", "null"],
                                "default": 50,
                            },
                        }
                    ],
                }
            }
        },
    }
    cli = openapi_cli_of(build_source(document))
    [listed] = functions_of(CLIInstall("prompts", cli))
    assert listed.line({}) == "prompts list-prompts"
    assert listed.line({"limit": 5}) == "prompts list-prompts --limit=5"
    with pytest.raises(
        ValueError,
        match="^--limit: cannot send null; leave it out for its default$",
    ):
        listed.line({"limit": None})


def test_a_one_item_list_stays_a_list_where_a_value_or_a_list_is_taken() -> (
    None
):
    either = build_cli(
        MCPSource(
            title="Search",
            tools=(
                MCPTool(
                    name="find",
                    description="Find one query or several.",
                    input_schema={
                        "type": "object",
                        "properties": {
                            "query": {
                                "anyOf": [
                                    {"type": "string"},
                                    {
                                        "type": "array",
                                        "items": {"type": "string"},
                                    },
                                ]
                            }
                        },
                    },
                    annotations={},
                ),
            ),
        )
    )
    [find] = functions_of(CLIInstall("search", either))
    assert find.line({"query": ["a"]}) == "search find --no-query --query=a"
    assert (
        find.line({"query": ["a", "b"]}) == "search find --query=a --query=b"
    )
    assert find.line({"query": "a"}) == "search find --query=a"


def test_generated_names_are_disambiguated_before_exposure_filtering() -> None:
    for cli, verb in (
        (PAGER, "ack"),
        (openapi_cli_of(build_source(OPENAPI_SPEC)), "list_items"),
        (
            functions_cli(
                'def quote():\n    "Price an order."\n    return 5\n'
            ),
            "quote",
        ),
    ):
        aliases = {
            "second": CLIInstall("second", cli, source_name="a_b"),
            "first": CLIInstall(
                "first", cli, source_name="a-b", code_mode=False, mcp=True
            ),
        }
        name = f"mcp__a_b__{verb}"
        compiled = CompiledTools(aliases)
        direct = compiled.resolve("mcp")
        assert direct[name].words[0] == "first"
        assert direct[name].source_name == "a-b"
        assert f"{name}__2" not in direct
        for code in (
            compiled.resolve(),
            compiled.resolve("codex"),
        ):
            assert name not in code
            assert code[f"{name}__2"].words[0] == "second"
            assert code[f"{name}__2"].source_name == "a_b"


@pytest.mark.asyncio
async def test_colliding_source_keys_keep_both_operations_callable() -> None:
    ws = Workspace({}, mode=MountMode.EXEC, machines=[MontyRuntime()])
    try:
        await ws.add_tools(
            {
                key: {
                    "source": {"cli": "git"},
                    "interfaces": {
                        "cli": alias,
                        "mcp": True,
                        "code_mode": True,
                    },
                }
                for key, alias in (("a_b", "second"), ("a-b", "first"))
            }
        )
        name = "mcp__a_b__version"
        for alias, key, tool in (
            ("first", "a-b", name),
            ("second", "a_b", f"{name}__2"),
        ):
            (hit,) = await ws.tools.search(f"{alias} version", limit=1)
            assert hit["source"] == key
            assert hit["mcp"] == tool
            assert hit["code_mode"] == {"monty": tool}
            assert "git version" in (await ws.tools.call(tool, {})).text
        agent = await ws.session(
            "agent", profile={"commands": {"first": "deny"}}
        )
        assert name not in agent.tools.mcp
        result = await agent.tools.code_execute(
            "monty", f'print((await {name}__2())["content"][0]["text"])'
        )
        assert "git version" in result.text
    finally:
        await ws.close()


def test_a_cli_with_no_subcommands_repeats_its_install_name() -> None:
    alone = CLI(
        spec=CommandSpec(name="x"), handlers={"": CLIHandler(fn=listed)}
    )
    [only] = functions_of(CLIInstall("pdftotext", alone))
    assert only.name == "mcp__pdftotext__pdftotext"
    assert only.words == ("pdftotext",)


def _shell_of(exit_code: int, out: str, err: str) -> CLIShell:
    async def shell(line: str, call: CLIInvocation | None = None) -> IOResult:
        return IOResult(
            exit_code=exit_code, stdout=out.encode(), stderr=err.encode()
        )

    return shell


GIVEN = {"incident_id": "INC-1", "by": "sam"}


@pytest.mark.asyncio
async def test_prepare_validators_once_and_check_every_call() -> None:
    with patch.object(
        Draft202012Validator,
        "check_schema",
        wraps=Draft202012Validator.check_schema,
    ) as prepare:
        fn = replace(
            functions_of(CLIInstall("pager", PAGER))[0],
            output_schema={"type": "integer"},
        )
        prepare.assert_not_called()
        ok = await call_function(fn, GIVEN, _shell_of(0, "1", ""), "codex")
        assert isinstance(ok, dict) and ok["isError"] is False
        bad = await call_function(fn, GIVEN, _shell_of(0, "{}", ""), "codex")
        assert isinstance(bad, dict) and bad["isError"] is True
        with pytest.raises(FunctionError, match="input schema"):
            await call_function(fn, {}, _shell_of(0, "1", ""), "claude_code")
        assert prepare.call_count == 2
        changed = replace(fn, output_schema={"type": "object"})
        assert changed.mcp_result("{}", False)["isError"] is False
        assert prepare.call_count == 3


def test_declared_mcp_results_validate_the_json_before_wrapping() -> None:
    ack = functions_of(CLIInstall("pager", PAGER))[0]
    count = replace(ack, output_schema=MappingProxyType({"type": "integer"}))
    assert count.mcp_result("0", False)["structuredContent"] == {"result": 0}
    detail = replace(
        ack,
        output_schema={
            "type": "object",
            "properties": {"id": {"type": "integer"}},
            "required": ["id"],
        },
    )
    valid = detail.mcp_result('{"id":1}', False)
    assert valid["structuredContent"] == {"id": 1}
    for fn, text in (
        (count, '"wrong"'),
        (detail, "{}"),
        (detail, '{"id":"wrong"}'),
        (detail, "invalid"),
        (detail, "[]"),
        (detail, "[" * 110 + "]" * 110),
    ):
        result = fn.mcp_result(text, False)
        assert result["isError"] is True
        assert mcp_text(result).startswith("The command completed")
        assert mcp_text(result).endswith(text)
        assert "structuredContent" not in result
    failed = detail.mcp_result("permission denied", True)
    assert failed["content"] == [{"type": "text", "text": "permission denied"}]
    assert "structuredContent" not in failed


@pytest.mark.asyncio
async def test_local_refs_resolve_in_the_wrapped_schema_and_call() -> None:
    rows = replace(
        functions_of(CLIInstall("pager", PAGER))[1],
        output_schema={
            "type": "array",
            "$defs": {"Id": {"type": "integer"}},
            "items": {"$ref": "#/$defs/Id"},
        },
    )
    entry = rows.definition
    assert entry is not None
    schema = entry["outputSchema"]
    assert isinstance(schema, dict)
    validator = Draft202012Validator(schema, registry=Registry())
    assert validator.is_valid({"result": [1]})
    assert not validator.is_valid({"result": ["bad"]})
    good = await call_function(rows, {}, _shell_of(0, "[1]", ""), "codex")
    assert isinstance(good, dict)
    assert good["structuredContent"] == {"result": [1]}
    bad = await call_function(rows, {}, _shell_of(0, '["bad"]', ""), "codex")
    assert isinstance(bad, dict)
    assert bad["isError"] is True
    assert "structuredContent" not in bad


@pytest.mark.parametrize(
    "key",
    ["properties", "patternProperties", "dependentSchemas", "dependencies"],
)
def test_local_refs_resolve_under_any_name_a_schema_gives_one(
    key: str,
) -> None:
    def rows(ref: str) -> dict[str, JsonValue]:
        return {
            "type": "array",
            "definitions": {"Id": {"type": "integer"}},
            "items": {key: {"default": {"$ref": ref}}},
        }

    fn = replace(
        functions_of(CLIInstall("pager", PAGER))[1],
        output_schema=rows("#/definitions/Id"),
    )
    assert fn.definition is not None
    schema = fn.definition["outputSchema"]
    assert isinstance(schema, dict)
    wrapped = rows("#/properties/result/definitions/Id")
    assert schema["properties"] == {"result": wrapped}


def test_declared_mcp_results_reject_remote_refs_without_fetching() -> None:
    remote = replace(
        functions_of(CLIInstall("pager", PAGER))[0],
        output_schema={"$ref": "https://example.invalid/schema"},
    )
    with patch("socket.getaddrinfo") as lookup:
        result = remote.mcp_result("{}", False)
    lookup.assert_not_called()
    assert result["isError"] is True
    assert "structuredContent" not in result


@pytest.mark.asyncio
async def test_openapi_search_describes_the_structured_result() -> None:
    rows = {"type": "array", "items": {"type": "integer"}}
    page = {"type": "object", "properties": {"items": rows}}
    spec = copy.deepcopy(OPENAPI_SPEC)
    for path, schema in (("/items", rows), ("/pages", page)):
        spec["paths"][path]["get"]["responses"] = {
            "200": {"content": {"application/json": {"schema": schema}}}
        }
    cli = openapi_cli_of(build_source(spec))
    table = CompiledTools({"items": CLIInstall("items", cli)}).resolve()
    items = table["mcp__items__list_items"]
    pages = table["mcp__items__list_pages"]
    ws = Workspace({})
    try:
        config = {
            "spec": "https://example.invalid/spec",
            "base_url": "https://example.invalid",
        }
        ws.register_cli("items", cli, config, mcp=True)
        for fn, schema in ((items, rows), (pages, page)):
            (match,) = await ws.tools.search(fn.name, mcp=True, limit=1)
            assert match["outputSchema"] == schema
            assert match["readOnlyHint"] is True
    finally:
        await ws.close()
    wrapped = {
        "type": "object",
        "properties": {"result": rows},
        "required": ["result"],
    }
    for fn, output, title in (
        (pages, page, "List records a page at a time"),
        (items, wrapped, "List the items"),
    ):
        known = {
            "name": fn.name,
            "description": fn.description,
            "inputSchema": fn.input_schema,
            "annotations": {"title": title, "readOnlyHint": True},
        }
        assert fn.definition == known
        assert definitions(table, {"query": fn.name}) == {
            "tools": [{**known, "outputSchema": output}]
        }
    shell = _shell_of(0, "[1,2]\n", "")
    result = await call_function(items, {}, shell, "codex")
    assert isinstance(result, dict)
    assert result["isError"] is False
    assert result["structuredContent"] == {"result": [1, 2]}
    assert await call_function(items, {}, shell, "claude_code") == [1, 2]


def test_an_api_operation_has_a_title_and_the_hint_that_fits_it() -> None:
    spec = copy.deepcopy(OPENAPI_SPEC)
    spec["paths"]["/uploads"]["post"]["summary"] = f"Upload {'x' * 60}."
    cli = openapi_cli_of(build_source(spec))
    hints = {
        fn.words[1]: (fn.definition or {})["annotations"]
        for fn in functions_of(CLIInstall("items", cli))
    }
    assert hints["list-items"] == {
        "title": "List the items",
        "readOnlyHint": True,
    }
    for name, title in (
        ("create-item", "Create an item"),
        ("upload", "Upload"),
        ("put-blob", "Store bytes"),
    ):
        assert hints[name] == {"title": title, "destructiveHint": True}


@pytest.mark.parametrize(
    "text, structured",
    [
        ('{"id":7,"at":null}', {"id": 7, "at": None}),
        ("{}", {}),
        ("[1]", None),
        ("gone for lunch", None),
        ("", None),
    ],
)
def test_an_api_answer_may_stray_from_what_its_spec_declares(
    text: str, structured: dict[str, JsonValue] | None
) -> None:
    spec = copy.deepcopy(OPENAPI_SPEC)
    schema = {
        "type": "object",
        "properties": {"id": {"type": "string"}, "at": {"type": "string"}},
        "required": ["id", "at"],
    }
    spec["paths"]["/items"]["get"]["responses"] = {
        "200": {"content": {"application/json": {"schema": schema}}}
    }
    cli = openapi_cli_of(build_source(spec))
    items = functions_of(CLIInstall("items", cli))[0]
    answer = {"content": [{"type": "text", "text": text}], "isError": False}
    if structured is not None:
        answer["structuredContent"] = structured
    assert items.mcp_result(text, False) == answer


@pytest.mark.asyncio
@pytest.mark.parametrize("code_mode", ["claude_code", "codex"])
async def test_a_file_an_api_sends_is_answered_as_one(
    code_mode: CodeMode,
) -> None:
    spec = copy.deepcopy(OPENAPI_SPEC)
    spec["paths"]["/uploads/picture"] = spec["paths"].pop("/uploads")
    async with served_openapi(spec) as api:
        ws = Workspace(
            {"/data": RAMVFS()},
            mode=MountMode.EXEC,
            machines=[MontyRuntime()],
            code_mode=code_mode,
        )
        try:
            config = {"spec": api.spec_url, "base_url": api.url}
            cli = await openapi_cli(config)
            ws.register_cli("items", cli, config, shell=False, mcp=True)
            await ws.shell("printf 'raw' > /data/a.bin")
            replace_item = ws.tools.mcp["mcp__items__replace_item"]
            upload = ws.tools.mcp["mcp__items__upload"]
            picture = {
                "type": "image",
                "data": base64.b64encode(PICTURE).decode(),
                "mimeType": "image/png",
            }
            for shown in (
                await replace_item.execute({"id__path": "picture"}),
                await upload.execute({"file": "/data/a.bin"}),
            ):
                assert shown.mcp == {"content": [picture], "isError": False}
                assert shown.text == f"image/png, {len(PICTURE)} bytes"
            file = await replace_item.execute({"id__path": "octets"})
            resource = {
                "uri": f"{api.url}/items/octets",
                "mimeType": "application/octet-stream",
                "blob": "AAE=",
            }
            assert file.mcp is not None
            assert file.mcp["content"] == [
                {"type": "resource", "resource": resource}
            ]
            block = 'reply["content"][0]' if code_mode == "codex" else "reply"
            for call in (
                'mcp__items__replace_item(id__path="picture")',
                'mcp__items__upload(file="/data/a.bin")',
            ):
                program = await ws.tools.code_execute(
                    "monty", f'reply = await {call}\nprint({block}["data"])'
                )
                assert program.text == f"{picture['data']}\n"
        finally:
            await ws.close()


@pytest.mark.asyncio
async def test_a_text_body_is_sent_as_given_and_bytes_from_a_file() -> None:
    spec = copy.deepcopy(OPENAPI_SPEC)
    spec["paths"]["/rows"] = {
        "put": {
            "operationId": "putRows",
            "requestBody": {
                "required": True,
                "content": {"text/csv": {"schema": {"type": "string"}}},
            },
        }
    }
    async with served_openapi(spec) as api:
        ws = Workspace({"/data": RAMVFS()}, mode=MountMode.EXEC)
        try:
            config = {"spec": api.spec_url, "base_url": api.url}
            cli = await openapi_cli(config)
            ws.register_cli("items", cli, config, shell=False, mcp=True)
            await ws.shell("printf 'raw' > /data/a.bin")
            rows = ws.tools.mcp["mcp__items__put_rows"]
            blob = ws.tools.mcp["mcp__items__put_blob"]
            assert (await rows.execute({})).is_error
            sent = await rows.execute({"body": "a,b\n1,2\n"})
            assert not sent.is_error
            assert not (await blob.execute({"body": "/data/a.bin"})).is_error
            assert (await blob.execute({"body": "/data/none.bin"})).is_error
        finally:
            await ws.close()
    assert [
        (one["path"], one["headers"]["content-type"], one["body"])
        for one in api.requests
    ] == [
        ("/rows", "text/csv", "a,b\n1,2\n"),
        ("/blobs", "application/octet-stream", "raw"),
    ]


@pytest.mark.asyncio
async def test_openapi_still_enforces_unique_items() -> None:
    spec = copy.deepcopy(OPENAPI_SPEC)
    body = spec["paths"]["/items"]["post"]["requestBody"]
    schema = body["content"]["application/json"]["schema"]
    schema["properties"]["tags"]["uniqueItems"] = True
    cli = openapi_cli_of(build_source(spec))
    create = functions_of(CLIInstall("items", cli))[1]
    with pytest.raises(FunctionError, match="do not match the input schema"):
        await call_function(
            create,
            {"name": "pear", "tags": ["a", "a"]},
            _shell_of(0, "", ""),
            "claude_code",
        )


@pytest.mark.asyncio
async def test_generated_tools_do_not_fetch_remote_schema_refs() -> None:
    ack = functions_of(CLIInstall("pager", PAGER))[0]
    remote = replace(
        ack, input_schema={"$ref": "https://example.invalid/schema"}
    )
    with pytest.raises(
        FunctionError, match="^pager ack: invalid input schema$"
    ):
        await call_function(remote, GIVEN, _shell_of(0, "", ""), "claude_code")


@pytest.mark.asyncio
async def test_claude_code_answers_the_text_reads_json_and_raises_a_failure() -> (
    None
):
    ack = functions_of(CLIInstall("pager", PAGER))[0]
    mode: CodeMode = "claude_code"
    done = _shell_of(0, "done\n", "")
    assert await call_function(ack, GIVEN, done, mode) == "done"
    read = _shell_of(0, '{"a": [1]}\n', "")
    assert await call_function(ack, GIVEN, read, mode) == {"a": [1]}
    torn = _shell_of(0, "[oops\n", "")
    assert await call_function(ack, GIVEN, torn, mode) == "[oops"
    number = _shell_of(0, "42\n", "")
    assert await call_function(ack, GIVEN, number, mode) == "42"
    with pytest.raises(FunctionError, match="^ack: nope$") as failed:
        await call_function(ack, GIVEN, _shell_of(1, "", "ack: nope\n"), mode)
    assert failed.value.tool == "mcp__pager__ack"
    with pytest.raises(FunctionError, match="pager ack: unknown argument"):
        await call_function(ack, {"nope": 1}, done, mode)


@pytest.mark.asyncio
async def test_codex_answers_an_mcp_result_for_a_failure_too() -> None:
    ack = functions_of(CLIInstall("pager", PAGER))[0]
    read = _shell_of(0, '{"a": 1}\n', "")
    assert await call_function(ack, GIVEN, read, "codex") == {
        "content": [{"type": "text", "text": '{"a": 1}'}],
        "structuredContent": {"a": 1},
        "isError": False,
    }
    for printed in ("[1]\n", "done\n"):
        plain = _shell_of(0, printed, "")
        assert await call_function(ack, GIVEN, plain, "codex") == {
            "content": [{"type": "text", "text": printed.rstrip("\n")}],
            "isError": False,
        }
    failed = _shell_of(1, "half", "ack: nope\n")
    assert await call_function(ack, GIVEN, failed, "codex") == {
        "content": [{"type": "text", "text": "ack: nope"}],
        "isError": True,
    }
    assert await call_function(ack, {"nope": 1}, read, "codex") == {
        "content": [
            {"type": "text", "text": "pager ack: unknown argument: nope"}
        ],
        "isError": True,
    }


@pytest.mark.asyncio
async def test_a_shell_command_tool_is_checked_against_the_servers_schema() -> (
    None
):
    """A tool with a shell command reads a flattened schema for its
    flags, but its call is checked against the server's own, so a
    branch's ``minProperties`` still holds."""
    cli = build_cli(
        MCPSource(
            title="Paged",
            tools=(
                MCPTool(
                    name="bounded",
                    description="Read a bounded page.",
                    input_schema={
                        "type": "object",
                        "allOf": [{**PAGED, "minProperties": 2}],
                    },
                    annotations={},
                ),
            ),
        )
    )
    [bounded] = functions_of(CLIInstall("paged", cli))
    ran = _shell_of(0, "read\n", "")
    assert await call_function(bounded, {"limit": 5}, ran, "codex") == {
        "content": [
            {
                "type": "text",
                "text": "paged bounded: arguments do not match the input "
                "schema",
            }
        ],
        "isError": True,
    }


@pytest.mark.asyncio
async def test_codex_reads_an_object_printed_after_whitespace() -> None:
    ack = functions_of(CLIInstall("pager", PAGER))[0]
    padded = _shell_of(0, '  \n{"a": 1}\n', "")
    assert await call_function(ack, GIVEN, padded, "codex") == {
        "content": [{"type": "text", "text": '  \n{"a": 1}'}],
        "isError": False,
        "structuredContent": {"a": 1},
    }


@pytest.mark.asyncio
async def test_codex_keeps_a_reply_too_deep_to_read_as_its_text() -> None:
    """A JSON reader can give up on deep nesting (Python's past its
    recursion limit), and a runtime's bridge encodes a value a frame or
    more a level; the call still succeeded, so past 100 levels it answers
    the text."""
    ack = functions_of(CLIInstall("pager", PAGER))[0]
    deep = "[" * 5000 + "]" * 5000
    shell = _shell_of(0, deep + "\n", "")
    assert await call_function(ack, GIVEN, shell, "codex") == {
        "content": [{"type": "text", "text": deep}],
        "isError": False,
    }
    for depth, structured in ((100, True), (101, False)):
        nested = '{"a": ' * depth + "1" + "}" * depth
        reply = _shell_of(0, nested + "\n", "")
        result = await call_function(ack, GIVEN, reply, "codex")
        assert isinstance(result, dict)
        assert ("structuredContent" in result) is structured
        assert result["content"] == [{"type": "text", "text": nested}]


PROGRAM = """
rows = await mcp__pager__list()
print(type(rows).__name__, len(rows))
for row in rows:
    if row["open"]:
        print(await mcp__pager__ack({"incident_id": row["id"], "by": "sam"}))
print(await mcp__pager__ack(incident_id="INC-9", by="kim"))
try:
    await mcp__pager__ack({"incident_id": "INC-0", "by": "sam"})
except RuntimeError as failed:
    print("failed:", failed)
"""

CODEX = """
listed = await mcp__pager__list()
print(listed["isError"], listed["content"][0]["text"][:12])
failed = await mcp__pager__ack({"incident_id": "INC-0", "by": "sam"})
print(failed["isError"], failed["content"][0]["text"])
"""


async def _ran_on(
    program: str, mode: CodeMode = "codex"
) -> tuple[int, str, str]:
    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines=[MontyRuntime()],
        code_mode=mode,
    )
    ws.register_cli("pager", PAGER)
    try:
        await ws.shell("cat > /prog.py", stdin=program.encode())
        ran = await ws.shell("python3 /prog.py")
        return ran.exit_code, await ran.stdout_str(), await ran.stderr_str()
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_monty_program_calls_a_subcommand_as_claude_code_answers() -> (
    None
):
    assert await _ran_on(PROGRAM, "claude_code") == (
        0,
        "list 2\nacknowledged INC-1 by sam\nacknowledged INC-9 by kim\n"
        "failed: ack: no such incident\n",
        "",
    )


@pytest.mark.asyncio
async def test_a_monty_program_gets_mcp_results_by_default_and_no_raise() -> (
    None
):
    assert await _ran_on(CODEX) == (
        0,
        'False [{"id": "INC\nTrue ack: no such incident\n',
        "",
    )


def _probe(handler: CLIHandler) -> CLI:
    return CLI(
        spec=CommandSpec(name="probe", subcommands=(CommandSpec(name="run"),)),
        handlers={"run": handler},
    )


async def _read_open_file(
    client: ConfigClient,
    paths: list[PathSpec],
    texts: list[str],
    ctx: Context,
) -> tuple[bytes, IOResult]:
    assert ctx.vfs is not None
    return await ctx.vfs.read("/doc"), IOResult()


@pytest.mark.asyncio
async def test_monty_publishes_open_writes_before_parallel_tools() -> None:
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    try:
        ws.register_cli("probe", _probe(CLIHandler(fn=_read_open_file)))
        result = await ws.tools.code_execute(
            "monty",
            """
import asyncio
file = open("/doc", "w")
file.write("alpha")
rows = await asyncio.gather(mcp__probe__run(), mcp__probe__run())
for row in rows:
    print(row["content"][0]["text"])
file.write(" beta")
print((await mcp__probe__run())["content"][0]["text"])
""",
        )
        assert not result.is_error
        assert result.text == "alpha\nalpha\nalpha beta\n"
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_monty_caps_pending_calls_and_releases_slots() -> None:
    gate = asyncio.Event()
    started = active = peak = 0
    denied: list[str] = []

    def release() -> None:
        if started + len(denied) >= 5:
            gate.set()

    def notify(message: str) -> None:
        denied.append(message)
        release()

    async def hold(
        client: ConfigClient,
        paths: list[PathSpec],
        texts: list[str],
        ctx: Context,
    ) -> tuple[bytes, IOResult]:
        nonlocal started, active, peak
        started += 1
        active += 1
        peak = max(peak, active)
        release()
        await gate.wait()
        active -= 1
        return b"ok", IOResult()

    ws = Workspace(
        {"/": RAMVFS()},
        mode=MountMode.EXEC,
        machines=[MontyRuntime()],
        code_mode_limits={"max_concurrent_calls": 2},
    )
    try:
        ws.register_cli("probe", _probe(CLIHandler(fn=hold)))
        result = await ws.tools.code_execute(
            "monty",
            """
import asyncio
async def attempt():
    try:
        await mcp__probe__run()
        return "ok"
    except RuntimeError as error:
        notify(str(error))
        return "denied"
rows = await asyncio.gather(*[attempt() for i in range(5)])
print(sorted(rows))
print(await attempt())
""",
            notify=notify,
        )
        assert not result.is_error
        assert result.text.startswith(
            "['denied', 'denied', 'denied', 'ok', 'ok']\nok\n"
        )
        assert len(denied) == 3
        assert all("CONCURRENT_CALLS_EXCEEDED" in item for item in denied)
        assert (peak, started, active) == (2, 3, 0)
    finally:
        gate.set()
        await ws.close()
