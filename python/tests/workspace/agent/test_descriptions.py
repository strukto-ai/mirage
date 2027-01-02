from dataclasses import replace

import pytest

from mirage import MountMode, Workspace
from mirage.commands.cli.mcp.types import MCPTool
from mirage.runtime.python.monty import MontyRuntime
from mirage.types import JsonValue
from mirage.workspace.agent import descriptions as shared
from mirage.workspace.tools.functions import ToolFunction

TOOLS = [
    "SHELL",
    "READ",
    "WRITE",
    "EDIT",
    "LS",
    "GREP",
    "GLOB",
    "CODE_EXECUTE",
    "CODE_WAIT",
]


def test_every_tool_has_a_description_and_an_input_schema() -> None:
    names = [f"{t}_DESCRIPTION" for t in TOOLS] + [f"{t}_INPUT" for t in TOOLS]
    assert sorted(shared.__all__) == sorted(names)
    for tool in TOOLS:
        assert getattr(shared, f"{tool}_DESCRIPTION").strip()
        schema = getattr(shared, f"{tool}_INPUT")
        assert schema["type"] == "object"
        assert set(schema["required"]) <= set(schema["properties"])
        for prop in schema["properties"].values():
            assert prop["description"]


def test_edit_description_documents_the_stale_check() -> None:
    # The tools refuse an edit to a file that moved since it was read, so
    # the description has to say so or the agent cannot tell that failure
    # from a bad old_string.
    assert "changed since it was last read" in shared.EDIT_DESCRIPTION
    assert "file over 8 MiB" in shared.EDIT_DESCRIPTION
    assert "replace_all=true" in shared.EDIT_DESCRIPTION


def _function(name: str, description: str = "") -> ToolFunction:
    schema: dict[str, JsonValue] = {
        "type": "object",
        "properties": {"weight": {}, "service": {}},
        "required": ["weight"],
    }
    return ToolFunction(name, (name,), description, schema, list)


def test_a_function_is_listed_by_its_name_its_keys_and_its_first_line() -> (
    None
):
    quote = _function("mcp__orders__quote", "Price a shipment.\nIn dollars.")
    assert (
        shared.signature(quote)
        == "mcp__orders__quote({weight, service?}): Price a shipment."
    )
    assert shared.signature(_function("bare")) == "bare({weight, service?})"


def test_code_execute_says_its_runtimes_its_mode_and_its_functions() -> None:
    quote = _function("mcp__orders__quote", "Price a shipment.")
    said = shared.code_execute_description(
        {quote.name: quote}, ("monty",), "claude_code"
    ).split("\n")
    assert said[0] == shared.CODE_EXECUTE_DESCRIPTION
    assert "Python" in said[1]
    assert "JavaScript" not in "\n".join(said)
    assert "raises an exception" in said[2]
    assert "await NAME" in said[3]
    assert said[4:6] == [
        "Functions (? marks an optional key):",
        "- mcp__orders__quote({weight, service?}): Price a shipment.",
    ]
    assert "`COMMAND --help`" in said[-1]
    codex = shared.code_execute_description(
        {quote.name: quote}, ("monty", "quickjs"), "codex"
    )
    assert "monty runs Python" in codex
    assert "quickjs runs JavaScript" in codex
    assert "isError" in codex


def test_code_execute_names_no_function_where_none_is_installed() -> None:
    python = shared.code_execute_description({}, ("monty",), "codex")
    assert "print(value)" in python
    assert "Functions" not in python
    js = shared.code_execute_description({}, ("quickjs",), "codex")
    assert "text(value)" in js
    assert "Python" not in js
    assert "log(...)" in shared.code_execute_description(
        {}, ("quickjs",), "claude_code"
    )


def test_codex_defers_declarations_to_the_live_catalog() -> None:
    fn = _function("quote", "A long description. " * 100)
    tool = MCPTool(fn.name, fn.description, fn.input_schema, {})
    quote = replace(
        fn,
        words=("orders", fn.name),
        operation=tool,
        source_name="orders",
        source_description="Shipping",
    )
    table = {quote.name: quote}
    js = shared.code_execute_description(table, ("quickjs",), "codex")
    python = shared.code_execute_description(table, ("monty",), "codex")
    for prompt in (js, python):
        assert prompt.index("### Global helpers") < prompt.index(
            "### `tool_search`"
        )
        for part in (
            "top-level await",
            "yield_control()",
            "notify(value)",
            "store(key, value)",
            "load(key)",
            "ALL_TOOLS",
            "cell_id",
            "code_wait",
        ):
            assert part in prompt
    for part in (
        "QuickJS async module",
        "// @exec:",
        "text(value)",
        "result.isError",
        "await Promise.all(calls)",
        "await tools.tool_search",
        "matches.tools",
        "match.description",
        "await tools[match.name](args)",
        "tool_search(args:",
        "query: string;",
        "undefined",
    ):
        assert part in js
    for part in (
        "A long description",
        "quote",
        "CLI",
        "shell",
        "inputSchema",
        "Functions (",
    ):
        assert part not in js
    hints = "Searchable sources\n- orders — Shipping"
    assert (
        js
        == shared.code_execute_description({}, ("quickjs",), "codex")
        + "\n\n"
        + hints
    )
    assert "// @exec:" not in python
    assert "result['content']" in python
    assert "result.content" not in python
    for part in (
        "Pydantic Monty",
        "fresh interpreter",
        "print(value)",
        "`None`",
        "import asyncio",
        "import json",
        "{name, description, inputSchema}",
        'await tool_search(query="linear create issue", limit=8)',
        'matches["tools"]',
        'match["inputSchema"]',
        'await tools[match["name"]](args)',
        "await NAME(key=value)",
        "await asyncio.gather(*calls)",
        "result['isError']",
        "structuredContent",
    ):
        assert part in python
    assert python == (
        shared.code_execute_description({}, ("monty",), "codex")
        + "\n\n"
        + hints
    )
    both = shared.code_execute_description(
        table, ("monty", "quickjs"), "codex"
    )
    assert python.removesuffix(hints) in both
    assert js in both
    assert both.count(hints) == 1
    for runtimes in (("monty",), ("monty", "quickjs")):
        said = shared.code_execute_description(table, runtimes, "claude_code")
        assert hints in said
        assert "fresh interpreter" not in said
        assert "ALL_TOOLS" not in said
    claude = shared.code_execute_description(
        table, ("quickjs",), "claude_code"
    )
    assert hints in claude
    assert "log(...)" in claude
    assert "isError" not in claude

    many = {f"q{i}": replace(quote, name=f"q{i}") for i in range(100)}
    assert shared.code_execute_description(many, ("quickjs",), "codex") == js
    assert shared.code_execute_description(many, ("monty",), "codex") == python
    assert (
        shared.code_execute_description(many, ("monty", "quickjs"), "codex")
        == both
    )
    for expected in (js, python, both):
        for part in ("quote", "weight", "Functions (", "A long description"):
            assert part not in expected
    mixed = shared.code_execute_description(
        {"ship": replace(_function("ship"), source_name="mail"), **table},
        ("quickjs",),
        "codex",
    )
    assert "Searchable sources\n- mail — cli\n- orders — Shipping" in mixed


def test_a_long_function_list_ends_with_a_count_of_the_rest() -> None:
    many = {
        f"f{index}": _function(f"f{index}", "x" * 100) for index in range(100)
    }
    said = shared.code_execute_description(
        many, ("monty",), "claude_code"
    ).split("\n")
    listed = [line for line in said if line.startswith("- f")]
    assert 0 < len(listed) < 100
    assert said[-2] == f"- and {100 - len(listed)} more"
    assert sum(len(line) + 1 for line in listed) <= shared.FUNCTION_LIST_LIMIT


def test_source_hints_keep_only_short_public_titles() -> None:
    fn = replace(
        _function("quote", "Operation description"),
        source_name="orders",
        source_description="Shipping\r\nDetails",
    )
    private = replace(
        fn, source_name="mail", source_description="https://private.example"
    )
    assert shared.source_hints([fn, private, fn]) == (
        "Searchable sources\n- mail — cli\n- orders — Shipping"
    )
    many = shared.source_hints(
        replace(fn, source_name=f"shop{i}", source_description="📦" * 200)
        for i in range(100)
    )
    assert many.startswith("Searchable sources\n- shop0 — " + "📦" * 79 + "…")
    assert many.endswith("\n…")
    assert len(many) <= shared.SOURCE_HINTS_LIMIT


@pytest.mark.asyncio
async def test_code_hints_follow_the_profile_and_enabled_interfaces() -> None:
    ws = Workspace({}, mode=MountMode.EXEC, machines=[MontyRuntime()])
    try:
        await ws.add_tools(
            {
                "repo": {
                    "source": {"cli": "git"},
                    "interfaces": {"cli": "vcs"},
                },
                "personal": {"source": {"cli": "git"}},
                "shellonly": {
                    "source": {"cli": "git"},
                    "interfaces": {"code_mode": False},
                },
            }
        )
        agent = await ws.session(
            "agent", profile={"commands": {"personal": "deny"}}
        )
        tool = agent.tools.code_tool()
        assert tool is not None
        assert tool.description.count("- repo — git (Content tracker)") == 1
        assert "personal" not in tool.description
        assert "shellonly" not in tool.description
        await ws.set_session_profile(
            "agent", {"commands": {"personal": "deny", "vcs": "deny"}}
        )
        tool = agent.tools.code_tool()
        assert tool is not None
        assert "Searchable sources" not in tool.description
    finally:
        await ws.close()
