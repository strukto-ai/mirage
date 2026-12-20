from dataclasses import replace

from mirage.commands.cli.mcp.types import MCPTool
from mirage.types import JsonValue
from mirage.workspace.tools import tool_descriptions as shared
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


def test_codex_js_defers_declarations_to_the_live_catalog() -> None:
    fn = _function("quote", "A long description. " * 100)
    tool = MCPTool(fn.name, fn.description, fn.input_schema, {})
    quote = replace(fn, words=("orders", fn.name), operation=tool)
    table = {quote.name: quote}
    js = shared.code_execute_description(table, ("quickjs",), "codex")
    for part in (
        "ALL_TOOLS",
        "text(value)",
        "isError",
        "Promise.all",
        "tools.tool_search",
        "tool_search(args:",
        "query: string;",
        "store(key, value)",
        "load(key)",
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
    assert js == shared.code_execute_description({}, ("quickjs",), "codex")
    python = shared.code_execute_description(table, ("monty",), "codex")
    assert "result['content']" in python
    assert "result.content" not in python
    for part in (
        "fresh interpreter",
        "import asyncio and json",
        "load(key)",
        "ALL_TOOLS lists",
        "{name, description, inputSchema}",
    ):
        assert part in python
    both = shared.code_execute_description(
        table, ("monty", "quickjs"), "codex"
    )
    assert python in both
    for runtimes in (("monty",), ("monty", "quickjs")):
        said = shared.code_execute_description(table, runtimes, "claude_code")
        assert "fresh interpreter" not in said
        assert "ALL_TOOLS" not in said
    claude = shared.code_execute_description(
        table, ("quickjs",), "claude_code"
    )
    assert "log(...)" in claude
    assert "isError" not in claude

    many = {f"q{i}": replace(quote, name=f"q{i}") for i in range(100)}
    long = shared.code_execute_description(many, ("quickjs",), "codex")
    assert long == js
    mixed = shared.code_execute_description(
        {"ship": _function("ship", "Ship now."), **table},
        ("quickjs",),
        "codex",
    )
    assert mixed == js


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
