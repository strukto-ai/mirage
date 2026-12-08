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
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from functools import partial

from openai.types.responses import FunctionToolParam
from pydantic_monty import (
    AsyncMonty,
    AsyncMontySession,
    MontyCrashedError,
    MontyRuntimeError,
    MontySyntaxError,
    ResourceLimits,
)

from mirage.types import JsonValue

from .constants import CODE_TOOL_DESCRIPTION, CODE_TOOLS, JINA_CODE_SYSTEM
from .jina_mcp import open_jina
from .types import Arm, CodeCall, Run

LIMITS = ResourceLimits(
    max_feed_duration_secs=60.0,
    max_memory=512 * 1024 * 1024,
    max_suspensions=2**31 - 1,
)


def code_tool(tools: list[FunctionToolParam]) -> FunctionToolParam:
    """The one python tool, describing each Jina tool the code can call
    with the server's own description and schema.

    Args:
        tools (list[FunctionToolParam]): Jina's tools as the MCP arm sees
            them.
    """
    listed = "\n\n".join(
        f"{tool['name']}: {tool.get('description') or ''}\n"
        f"Arguments: {json.dumps(tool.get('parameters'))}"
        for tool in tools
    )
    return {
        "type": "function",
        "name": CODE_TOOLS[0],
        "description": CODE_TOOL_DESCRIPTION + listed,
        "parameters": {
            "type": "object",
            "properties": {
                "code": {"type": "string", "description": "The Python to run."}
            },
            "required": ["code"],
            "additionalProperties": False,
        },
        "strict": True,
    }


def first_argument(tool: FunctionToolParam) -> str:
    """The argument a positional value fills: the tool's first required
    one.

    Args:
        tool (FunctionToolParam): the Jina tool.
    """
    schema = tool.get("parameters") or {}
    required = schema.get("required")
    return str(required[0]) if isinstance(required, list) and required else ""


def external(
    tool: FunctionToolParam,
    call: Callable[[str, dict[str, JsonValue]], Awaitable[tuple[str, bool]]],
    run: Run,
) -> Callable[..., Awaitable[str]]:
    """The async function the code calls for one Jina tool: it records the
    call, returns the tool's text and raises ``RuntimeError`` on an error,
    which reaches the code under that name.

    Args:
        tool (FunctionToolParam): the Jina tool.
        call (Callable[..., Awaitable[tuple[str, bool]]]): sends one call
            to Jina's MCP server.
        run (Run): the counters to fill.
    """
    name = tool["name"]
    first = first_argument(tool)

    async def function(*args: JsonValue, **kwargs: JsonValue) -> str:
        if len(args) > 1 or (args and first in kwargs):
            raise TypeError(f"{name} takes one positional argument, {first}")
        given: dict[str, JsonValue] = dict(kwargs)
        if args:
            given[first] = args[0]
        text, failed = await call(name, given)
        run.code_calls.append(
            CodeCall(run.turns, name, given, len(text), failed)
        )
        if failed:
            raise RuntimeError(text)
        return text

    return function


async def run_code(
    session: AsyncMontySession,
    functions: dict[str, Callable[..., Awaitable[str]]],
    prefix: str,
    name: str,
    args: dict[str, JsonValue],
) -> tuple[str, bool]:
    """Run one python call in the question's session: what it prints, and
    the traceback when it raises.

    Args:
        session (AsyncMontySession): the question's REPL session.
        functions (dict[str, Callable[..., Awaitable[str]]]): the Jina
            tools the code can await.
        prefix (str): the log prefix of this question and arm.
        name (str): the tool.
        args (dict[str, JsonValue]): the tool's input.
    """
    code = args.get("code")
    print(f"{prefix} >>> {code}")
    if name not in CODE_TOOLS or not isinstance(code, str):
        return f"{name} is not available in this task", True
    printed: list[str] = []
    try:
        await session.feed_run(
            code,
            external_lookup=functions,
            print_callback=lambda _stream, text: printed.append(text),
        )
    except MontyCrashedError as error:
        reason = "timed out" if error.timed_out else "crashed"
        return "".join(printed) + f"python: worker {reason}\n", True
    except (MontySyntaxError, MontyRuntimeError) as error:
        traceback = error.display(format="traceback")
        return "".join(printed) + traceback + "\n", True
    return "".join(printed) or "(no output)", False


@asynccontextmanager
async def open_jina_code(
    jina_key: str, run: Run, prefix: str
) -> AsyncIterator[Arm]:
    """The Jina code arm: one python tool over a Monty session that lasts
    the question, whose async ``search_web`` and ``read_url`` call Jina's
    MCP server. Only what the code prints reaches the model.

    Args:
        jina_key (str): the key sent to the server.
        run (Run): the counters to fill.
        prefix (str): the log prefix of this question and arm.
    """
    async with open_jina(jina_key, run, prefix) as jina:
        functions = {
            tool["name"]: external(tool, jina.call, run) for tool in jina.tools
        }
        async with AsyncMonty() as pool:
            async with pool.checkout(limits=LIMITS) as session:
                yield Arm(
                    JINA_CODE_SYSTEM,
                    [code_tool(jina.tools)],
                    partial(run_code, session, functions, prefix),
                )
