from mirage.workspace.cli.functions import CLIFunction
from mirage.workspace.tools import tool_descriptions as shared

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


def test_every_tool_has_a_description_and_an_input_schema():
    names = [f"{t}_DESCRIPTION" for t in TOOLS] + [f"{t}_INPUT" for t in TOOLS]
    assert sorted(shared.__all__) == sorted(names)
    for tool in TOOLS:
        assert getattr(shared, f"{tool}_DESCRIPTION").strip()
        schema = getattr(shared, f"{tool}_INPUT")
        assert schema["type"] == "object"
        assert set(schema["required"]) <= set(schema["properties"])
        for prop in schema["properties"].values():
            assert prop["description"]


def test_edit_description_documents_the_stale_check():
    # The tools refuse an edit to a file that moved since it was read, so
    # the description has to say so or the agent cannot tell that failure
    # from a bad old_string.
    assert "changed since it was last read" in shared.EDIT_DESCRIPTION
    assert "replace_all=true" in shared.EDIT_DESCRIPTION


def _function(name: str, description: str = "") -> CLIFunction:
    schema = {
        "type": "object",
        "properties": {"weight": {}, "service": {}},
        "required": ["weight"],
    }
    return CLIFunction(name, (name,), description, schema, list)


def test_a_function_is_listed_by_its_name_its_keys_and_its_first_line():
    quote = _function("mcp__orders__quote", "Price a shipment.\nIn dollars.")
    assert (
        shared.signature(quote)
        == "mcp__orders__quote({weight, service?}): Price a shipment."
    )
    assert shared.signature(_function("bare")) == "bare({weight, service?})"


def test_code_execute_says_its_runtimes_its_mode_and_its_functions():
    quote = _function("mcp__orders__quote", "Price a shipment.")
    said = shared.code_execute_description(
        {quote.name: quote}, ("monty",), "claude_code"
    ).split("\n")
    assert said[0] == shared.CODE_EXECUTE_DESCRIPTION
    assert said[1] == "Runtimes: monty (Python, a subset of it)."
    assert "raises when the command fails" in said[3]
    assert said[4:6] == [
        "Functions:",
        "- mcp__orders__quote({weight, service?}): Price a shipment.",
    ]
    assert "`COMMAND --help`" in said[-1]
    codex = shared.code_execute_description(
        {quote.name: quote}, ("monty", "quickjs"), "codex"
    )
    assert (
        "Runtimes: monty (Python, a subset of it), quickjs (JavaScript)."
        in codex
    )
    assert "isError" in codex


def test_code_execute_names_no_function_where_none_is_installed():
    assert shared.code_execute_description({}, ("monty",), "codex") == (
        f"{shared.CODE_EXECUTE_DESCRIPTION}\n"
        "Runtimes: monty (Python, a subset of it)."
    )


def test_a_long_function_list_ends_with_a_count_of_the_rest():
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
