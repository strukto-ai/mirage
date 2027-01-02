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

from collections.abc import Iterable, Mapping, Sequence

from mirage.runtime.types import CodeMode, CodeRuntime
from mirage.types import JsonValue
from mirage.workspace.code_mode.config import CodeModeLimits
from mirage.workspace.tools.functions import ToolFunction, python_functions
from mirage.workspace.tools.search.code_mode import SEARCH_DESCRIPTION
from mirage.workspace.tools.search.metadata import source_title

SHELL_DESCRIPTION = (
    "Run a shell command line on the Mirage virtual filesystem, in the "
    "session's working directory. Supports pipes, redirects, cat, grep, "
    "find, head, tail, ls, wc, sort, uniq, tee and any other Unix command "
    "on mounts (S3, disk, RAM, etc.); a cd or export holds for the next "
    "call. Files with no registered renderer, such as .parquet or .orc, "
    "read back as raw bytes."
)

READ_DESCRIPTION = (
    "Read the contents of a file on the Mirage virtual filesystem. "
    "Returns line-numbered text. "
    "Optionally pass 'offset' (default 0) to start at a given line "
    "and 'limit' (default 2000) to cap the number of lines returned."
)

WRITE_DESCRIPTION = (
    "Write a file on the Mirage virtual filesystem, creating missing parent "
    "directories. An existing file must be read in full first, and the write fails "
    "if it changed since; use edit to change part of a file. To write several "
    "files in one call, pass files, a list of {path, content}, instead of path "
    "and content: every file is checked first and none is written if any "
    "check fails."
)

EDIT_DESCRIPTION = (
    "Replace a string in a UTF-8 file on the Mirage virtual filesystem. "
    "Fails if the file changed since it was last read (reading part of a file "
    "over 8 MiB does not count), old_string is not found, or old_string "
    "appears more than once. "
    "Pass replace_all=true (default false) to replace every occurrence. To "
    "make several edits in one call, in one file or many, pass edits, a list "
    "of {path, old_string, new_string, replace_all}, instead: edits to one "
    "file apply in order, and none is written if any edit fails."
)

LS_DESCRIPTION = (
    "List files and directories at the given path "
    "on the Mirage virtual filesystem."
)

GREP_DESCRIPTION = (
    "Search files on the Mirage virtual filesystem for a regular "
    "expression, recursively under path, as GNU grep -rn does. Prints "
    "file:line:text for each match. Finding nothing is not an error."
)

GLOB_DESCRIPTION = (
    "Find files on the Mirage virtual filesystem whose path matches a "
    "pattern such as **/*.py, where ** matches any number of directories. "
    "Returns one path per line, sorted."
)

_LIFECYCLE = (
    "If a call returns a cell_id, use code_wait with that ID "
    "to collect new output or stop the program. Each call returns about 10000 "
    "tokens by default. Truncated output cannot be recovered by waiting."
)

CODE_EXECUTE_DESCRIPTION = (
    "Run code in this session's working directory. Use it to combine "
    "calls or filter large results before returning them. Files persist. "
    "Use store(key, value) and load(key) to share JSON across calls. "
    + _LIFECYCLE
)

SHELL_INPUT: dict[str, JsonValue] = {
    "type": "object",
    "properties": {
        "command": {
            "type": "string",
            "description": "The command line to run.",
        },
    },
    "required": ["command"],
}

READ_INPUT: dict[str, JsonValue] = {
    "type": "object",
    "properties": {
        "path": {
            "type": "string",
            "description": "Absolute path of the file to read.",
        },
        "offset": {
            "type": "integer",
            "minimum": 0,
            "description": "First line to return, zero-based (default 0).",
        },
        "limit": {
            "type": "integer",
            "minimum": 1,
            "description": "Maximum number of lines to return (default 2000).",
        },
    },
    "required": ["path"],
}

WRITE_INPUT: dict[str, JsonValue] = {
    "type": "object",
    "properties": {
        "path": {
            "type": "string",
            "description": "Absolute path of the file to write.",
        },
        "content": {
            "type": "string",
            "description": "The text to write.",
        },
        "files": {
            "type": "array",
            "minItems": 1,
            "description": (
                "Several files to write in one call, in place of path and "
                "content."
            ),
            "items": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Absolute path of the file to write.",
                    },
                    "content": {
                        "type": "string",
                        "description": "The text to write.",
                    },
                },
                "required": ["path", "content"],
            },
        },
    },
    "required": [],
}

EDIT_INPUT: dict[str, JsonValue] = {
    "type": "object",
    "properties": {
        "path": {
            "type": "string",
            "description": "Absolute path of the file to edit.",
        },
        "old_string": {
            "type": "string",
            "description": "The exact text to replace.",
        },
        "new_string": {
            "type": "string",
            "description": "The text to put in its place.",
        },
        "replace_all": {
            "type": "boolean",
            "description": (
                "Replace every occurrence instead of exactly one "
                "(default false)."
            ),
        },
        "edits": {
            "type": "array",
            "minItems": 1,
            "description": (
                "Several edits to make in one call, in place of path, "
                "old_string, new_string and replace_all; edits to one file "
                "apply in order."
            ),
            "items": {
                "type": "object",
                "properties": {
                    "path": {
                        "type": "string",
                        "description": "Absolute path of the file to edit.",
                    },
                    "old_string": {
                        "type": "string",
                        "description": "The exact text to replace.",
                    },
                    "new_string": {
                        "type": "string",
                        "description": "The text to put in its place.",
                    },
                    "replace_all": {
                        "type": "boolean",
                        "description": (
                            "Replace every occurrence instead of exactly "
                            "one (default false)."
                        ),
                    },
                },
                "required": ["path", "old_string", "new_string"],
            },
        },
    },
    "required": [],
}

_CODE: dict[str, JsonValue] = {"type": "string", "description": "The program."}
_RUNTIME = {
    "type": "string",
    "description": (
        "Choose monty for Python or quickjs for JavaScript "
        "when both are available."
    ),
}

_YIELD: dict[str, JsonValue] = {
    "type": "integer",
    "minimum": 0,
    "maximum": 9007199254740991,
    "description": (
        "Return after this many milliseconds if still running. "
        "Defaults to 10000."
    ),
}
_TOKENS: dict[str, JsonValue] = {
    "type": "integer",
    "minimum": 0,
    "maximum": 9007199254740991,
    "description": (
        "Approximate output budget for this call, four UTF-8 bytes per "
        "token. Defaults to 10000. Excess output is discarded with a notice."
    ),
}
CODE_WAIT_DESCRIPTION = (
    "Collect new output from a code_execute cell in this session. "
    "Use the same cell_id while running. A final result closes the cell. "
    "Set terminate to true to stop it and collect remaining output."
)
CODE_WAIT_INPUT: dict[str, JsonValue] = {
    "type": "object",
    "properties": {
        "cell_id": {
            "type": "string",
            "minLength": 1,
            "description": "The running cell ID from code_execute.",
        },
        "yield_time_ms": _YIELD,
        "max_tokens": _TOKENS,
        "terminate": {
            "type": "boolean",
            "description": "Stop the running cell.",
        },
    },
    "required": ["cell_id"],
    "additionalProperties": False,
}

CODE_EXECUTE_INPUT: dict[str, JsonValue] = {
    "type": "object",
    "properties": {
        "runtime": {**_RUNTIME, "enum": ["monty", "quickjs"]},
        "code": _CODE,
        "yield_time_ms": _YIELD,
        "max_output_tokens": _TOKENS,
    },
    "required": ["code"],
}


def code_execute_input(
    runtimes: Sequence[CodeRuntime],
) -> dict[str, JsonValue]:
    """Present a runtime choice only when the session offers both languages.

    Args:
        runtimes (Sequence[CodeRuntime]): the available sandboxes.
    """
    properties: dict[str, JsonValue] = {"code": dict(_CODE)}
    if len(runtimes) > 1:
        properties["runtime"] = {**_RUNTIME, "enum": list(runtimes)}
    return {
        "type": "object",
        "properties": {
            **properties,
            "yield_time_ms": dict(_YIELD),
            "max_output_tokens": dict(_TOKENS),
        },
        "required": list(properties),
        "additionalProperties": False,
    }


LS_INPUT: dict[str, JsonValue] = {
    "type": "object",
    "properties": {
        "path": {
            "type": "string",
            "description": "Absolute path of the directory to list.",
        },
    },
    "required": ["path"],
}

GREP_INPUT: dict[str, JsonValue] = {
    "type": "object",
    "properties": {
        "pattern": {
            "type": "string",
            "description": "Regular expression to search for.",
        },
        "path": {
            "type": "string",
            "description": "Absolute path of the file or directory to search under.",
        },
        "ignore_case": {
            "type": "boolean",
            "description": "Match case-insensitively (-i).",
        },
        "fixed_strings": {
            "type": "boolean",
            "description": (
                "Read pattern as a literal string, not a regex (-F)."
            ),
        },
        "include": {
            "type": "string",
            "description": (
                "Search only files whose name matches this glob, such as "
                "*.py (--include)."
            ),
        },
        "context": {
            "type": "integer",
            "minimum": 0,
            "description": (
                "Lines of context to print around each match (-C)."
            ),
        },
        "files_with_matches": {
            "type": "boolean",
            "description": ("Print only the names of files that match (-l)."),
        },
        "count": {
            "type": "boolean",
            "description": (
                "Print only a count of matching lines per file (-c)."
            ),
        },
        "max_count": {
            "type": "integer",
            "minimum": 1,
            "description": (
                "Stop each file after this many matching lines (-m)."
            ),
        },
    },
    "required": ["pattern", "path"],
}

GLOB_INPUT: dict[str, JsonValue] = {
    "type": "object",
    "properties": {
        "pattern": {
            "type": "string",
            "description": (
                "Pathname pattern such as **/*.py or src/*.ts; a relative "
                "one is matched under path."
            ),
        },
        "path": {
            "type": "string",
            "description": (
                "Absolute path of the directory a relative pattern is "
                "matched under (default /)."
            ),
        },
    },
    "required": ["pattern"],
}

# The characters of a workspace's function list a description shows; past
# it the list is cut and says how many it left out.
FUNCTION_LIST_LIMIT = 1500
SOURCE_HINTS_LIMIT = 512

_CODEX_JS = (
    """Run JavaScript in a fresh QuickJS async module to combine tool calls.
- Pass raw JavaScript in `code`. Use top-level await, e.g. `await tools.NAME(args)`.
- Run independent calls in parallel with `await Promise.all(calls)`.
- Check `result.isError`. Read `result.structuredContent` when present
  or inspect `result.content`. Filter large results before returning them.
- Optionally start with `// @exec: {"yield_time_ms": 1000, "max_output_tokens": 2000}`.

### Global helpers
- `text(value)` appends output. `exit()` ends the program.
- `yield_control()` requests an early batch. `notify(value)` reports progress.
- `store(key, value)` saves JSON for later calls in this session.
- `load(key)` returns the value or `undefined` for a missing key.
- `ALL_TOOLS` lists enabled tools as `{name, description}` entries.

### `tool_search`
"""
    + SEARCH_DESCRIPTION
    + "\n\n"
    + _LIFECYCLE
)


_CODEX_PYTHON = (
    """Run Python in a fresh interpreter with Pydantic Monty to combine tool calls.
- Pass raw Python in `code`. Monty supports a subset of Python.
- Use top-level await, e.g. `await NAME(key=value)`.
- Run independent calls in parallel with `import asyncio` and
  `await asyncio.gather(*calls)`.
- Check `result['isError']`. Read `result.get('structuredContent')` when present
  or inspect `result['content']`. Filter large results before returning them.
- For JSON text, `import json` and use `json.loads` to parse it.

### Global helpers
- `print(value)` appends output. `exit()` ends the program.
- `yield_control()` requests an early batch. `notify(value)` reports progress.
- `store(key, value)` saves JSON for later calls in this session.
- `load(key)` returns the value or `None` for a missing key.
- `ALL_TOOLS` lists enabled tools as `{name, description, inputSchema}` entries.

### `tool_search`
Search by source, operation or parameter with
`matches = await tool_search(query="linear create issue", limit=8)`.
Choose a match from `matches["tools"]`. Read its JSON schema
in `match["inputSchema"]`. Use the exact name in `await tools[match["name"]](args)`
with one dictionary."""
    + "\n\n"
    + _LIFECYCLE
)

_RUNS: dict[CodeRuntime, str] = {
    "monty": "Python (Monty subset). Use print(value) for output.",
    "quickjs": "JavaScript (QuickJS).",
}


def source_hints(functions: Iterable[ToolFunction]) -> str:
    """List searchable sources without disclosing operation schemas.

    Args:
        functions (Iterable[ToolFunction]): operations visible to this
            session on the selected interface.
    """
    sources = {fn.source_name: fn for fn in functions if fn.source_name}
    if not sources:
        return ""
    hints = "Searchable sources"
    for name, fn in sorted(sources.items()):
        title = source_title(fn)
        line = f"\n- {name} — {title}"
        if len(hints) + len(line) + 2 > SOURCE_HINTS_LIMIT:
            return hints + "\n…"
        hints += line
    return hints


def signature(function: ToolFunction, *, describe: bool = True) -> str:
    """A function as one line of a list: its name, the keys of the object
    it takes, each optional one marked ``?``, and its description's first
    line.

    Args:
        function (ToolFunction): the function.
        describe (bool): include the first line of its description.
    """
    properties = function.input_schema.get("properties")
    wanted = function.input_schema.get("required")
    required = wanted if isinstance(wanted, list) else []
    keys = [
        key if key in required else f"{key}?"
        for key in (properties if isinstance(properties, dict) else {})
    ]
    said = f"{function.name}({{{', '.join(keys)}}})"
    if not describe:
        return said
    first = function.description.strip().partition("\n")[0]
    return f"{said}: {first}" if first else said


def budget_description(limits: CodeModeLimits) -> str:
    """Tell agents the effective tool budget when they discover code_execute."""
    return (
        f"Tool calls per program are limited to {limits.max_calls}, up to "
        f"{limits.max_concurrent_calls} at once. JSON byte limits are "
        f"{limits.max_request_bytes} per request and {limits.max_response_bytes} "
        f"per response, {limits.max_total_request_bytes} sent and "
        f"{limits.max_total_response_bytes} received in total. "
        "If a response is withheld, verify writes before retrying."
    )


def code_execute_description(
    functions: Mapping[str, ToolFunction],
    runtimes: Sequence[CodeRuntime],
    mode: CodeMode,
) -> str:
    """Describe the available runtimes and how to discover and call tools.

    Codex looks up signatures in the live catalog. Claude Code also
    receives a list of signatures up to ``FUNCTION_LIST_LIMIT`` characters.

    Args:
        functions (Mapping[str, ToolFunction]): the workspace's functions,
            by name.
        runtimes (Sequence[CodeRuntime]): the sandboxes a program may
            run on.
        mode (CodeMode): whose code mode the functions answer as.
    """
    if mode == "codex":
        if len(runtimes) > 1:
            prompt = (
                f"monty runs Python\n{_CODEX_PYTHON}\n\n"
                f"quickjs runs JavaScript\n{_CODEX_JS}"
            )
        else:
            prompt = _CODEX_JS if "quickjs" in runtimes else _CODEX_PYTHON
        hints = source_hints(functions.values())
        return f"{prompt}\n\n{hints}" if hints else prompt
    mcp_only = bool(functions) and all(
        fn.mcp_tool is not None for fn in functions.values()
    )
    lines = [
        "Run code with MCP tools. Use store(key, value) and load(key) "
        "to share JSON across calls. " + _LIFECYCLE
        if mcp_only
        else CODE_EXECUTE_DESCRIPTION
    ]
    for runtime in runtimes:
        prefix = f"{runtime} runs " if len(runtimes) > 1 else ""
        lines.append(prefix + _RUNS[runtime])
        if runtime == "quickjs":
            lines.append(
                "Return the last expression. Use log(...) for more output."
            )
    if not functions:
        return "\n".join(lines)
    lines.append(
        "Calls return text or parsed JSON objects and arrays. "
        "A failed call raises an exception."
    )
    if any(fn.mcp_tool is not None for fn in functions.values()):
        if "quickjs" in runtimes:
            lines.append("For names with punctuation use tools[name](args).")
        if "monty" in runtimes:
            aliases = python_functions(functions)
            if "quickjs" not in runtimes:
                functions = aliases
            elif aliases.keys() != functions.keys():
                lines.append(
                    "For Python aliases of reserved names or names with "
                    "punctuation, use tool_search."
                )
    if "monty" in runtimes:
        lines.append(
            "Python: await NAME(key=value). "
            "Use asyncio.gather for independent calls after import asyncio. "
            'Find tools with await tool_search(query="linear create issue", limit=8).'
        )
    if "quickjs" in runtimes:
        javascript = (
            "JavaScript: await tools.NAME({key: value}). "
            "Use Promise.all for independent calls. "
            "Find tools with "
            'await tools.tool_search({query: "linear create issue", limit: 8}).'
        )
        javascript += " You can also call NAME directly."
        lines.append(javascript)
    hints = source_hints(functions.values())
    if hints:
        lines.append(hints)
    lines.append("Functions (? marks an optional key):")
    shown = 0
    for count, function in enumerate(functions.values()):
        line = f"- {signature(function, describe=not mcp_only)}"
        shown += len(line) + 1
        if shown > FUNCTION_LIST_LIMIT:
            lines.append(f"- and {len(functions) - count} more")
            break
        lines.append(line)
    search = (
        "Search returns {tools: [{name, description, inputSchema}]}. "
        "Search by source name or keyword."
    )
    if not mcp_only:
        search += (
            " If shell is available, use `COMMAND --help` for full arguments."
        )
    lines.append(search)
    return "\n".join(lines)


__all__ = [
    "SHELL_DESCRIPTION",
    "READ_DESCRIPTION",
    "WRITE_DESCRIPTION",
    "EDIT_DESCRIPTION",
    "LS_DESCRIPTION",
    "GREP_DESCRIPTION",
    "GLOB_DESCRIPTION",
    "CODE_EXECUTE_DESCRIPTION",
    "SHELL_INPUT",
    "READ_INPUT",
    "WRITE_INPUT",
    "EDIT_INPUT",
    "LS_INPUT",
    "GREP_INPUT",
    "GLOB_INPUT",
    "CODE_EXECUTE_INPUT",
    "CODE_WAIT_INPUT",
    "CODE_WAIT_DESCRIPTION",
]
