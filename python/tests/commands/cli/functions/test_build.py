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

import ast
import json

import pytest

from mirage import MountMode, Workspace
from mirage.accessor.base import NOOPAccessor
from mirage.commands.cli.functions import FunctionsError, functions_cli
from mirage.commands.cli.functions.call import call_function, program
from mirage.commands.config import Context
from mirage.runtime.python.local.runtime import LocalRuntime
from mirage.runtime.python.monty import MontyRuntime
from mirage.vfs.ram import RAMVFS

SOURCE = '''import json

RATES = {"standard": 5, "express": 15}


def quote(weight: float, service: str = "standard") -> dict:
    """Price a shipment.

    Args:
        weight: Kilograms.
        service: standard or express.
    """
    return {"service": service, "price": round(weight * RATES[service], 2)}


async def cheapest(weights: list[float]) -> str:
    """Name the cheapest of several shipments, priced as standard."""
    priced = [await mcp__orders__quote(weight=weight) for weight in weights]
    prices = [json.loads(one["content"][0]["text"])["price"] for one in priced]
    return f"cheapest is {min(prices)}"


def note(text: str, loud: bool = False, tags: list[str] | None = None):
    """Write a note to /notes.txt."""
    with open("/notes.txt", "a") as out:
        out.write((text.upper() if loud else text) + " " + ",".join(tags or []) + "\\n")
'''


async def _ran(lines: list[str]) -> list[tuple[int, str, str]]:
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    ws.register_cli("orders", functions_cli(SOURCE))
    try:
        answers = []
        for line in lines:
            ran = await ws.shell(line)
            answers.append(
                (ran.exit_code, await ran.stdout_str(), await ran.stderr_str())
            )
        return answers
    finally:
        await ws.close()


def test_each_function_is_a_subcommand_that_keeps_the_files_source():
    cli = functions_cli(SOURCE)
    assert [node.name for node in cli.spec.subcommands] == [
        "quote",
        "cheapest",
        "note",
    ]
    assert sorted(cli.handlers) == ["cheapest", "note", "quote"]
    assert cli.functions is not None
    assert cli.functions.source == SOURCE
    assert [one.name for one in cli.functions.functions] == [
        "quote",
        "cheapest",
        "note",
    ]


def test_a_call_runs_the_files_text_then_an_async_function_by_asyncio_run():
    quote, cheapest, _ = functions_cli(SOURCE).functions.functions
    assert program("X = 1\n", quote, {}).startswith("X = 1\n\n")
    assert '_said = quote(**_json.loads("{\\"weight\\":2.5}"))' in program(
        "", quote, {"weight": 2.5}
    )
    assert '_said = _asyncio.run(cheapest(**_json.loads("{}")))' in program(
        "", cheapest, {}
    )
    own = "def _json(x):\n    return x\n__said = 1\n"
    assert (
        '___said = ___asyncio.run(cheapest(**___json.loads("{}")))'
        in program(own, cheapest, {})
    )


def test_a_call_reads_no_name_the_file_binds_but_print():
    quote, _, _ = functions_cli(SOURCE).functions.functions
    text = program("argv = []\nstr = int\nisinstance = None\n", quote, {})
    tail = text.split("isinstance = None\n", 1)[1]
    assert "argv" not in tail
    assert "isinstance" not in tail
    assert "str(" not in tail
    arguments = {"note": '{p} $& "q" \ud800 é'}
    line = next(
        one
        for one in program("", quote, arguments).splitlines()
        if one.startswith("_said = ")
    )
    literal = line.removeprefix("_said = quote(**_json.loads(")[:-2]
    assert json.loads(ast.literal_eval(literal)) == arguments


def test_an_argument_no_option_can_carry_is_refused():
    with pytest.raises(FunctionsError) as refused:
        functions_cli('def f(help: str):\n    """F."""\n')
    assert str(refused.value) == (
        "function 'f': property 'help' has no option name of its own"
    )


@pytest.mark.asyncio
async def test_a_function_runs_as_its_subcommand_with_generated_help():
    listed, usage, priced, express = await _ran(
        [
            "orders --help",
            "orders quote --help",
            "orders quote --weight 2.5",
            "orders quote --weight 2 --service express",
        ]
    )
    assert listed == (
        0,
        "usage: orders [-h] {quote,cheapest,note} ...\n\n"
        "commands:\n"
        "  quote     Price a shipment.\n"
        "  cheapest  Name the cheapest of several shipments, priced as standard.\n"
        "  note      Write a note to /notes.txt.\n\n"
        "options:\n"
        "  -h, --help  Show this help and exit\n\n"
        "Each subcommand takes its arguments as flags; its --help lists them.\n",
        "",
    )
    assert usage == (
        0,
        "usage: orders quote --weight WEIGHT [--service SERVICE] [-h]\n\n"
        "Price a shipment.\n\n"
        "options:\n"
        "  --weight WEIGHT    Kilograms. (required)\n"
        '  --service SERVICE  standard or express. (default: "standard")\n'
        "  -h, --help         Show this help and exit\n",
        "",
    )
    assert priced == (0, '{"service": "standard", "price": 12.5}\n', "")
    assert express == (0, '{"service": "express", "price": 30}\n', "")


@pytest.mark.asyncio
async def test_a_line_the_signature_refuses_never_runs_the_function():
    missing, mistyped = await _ran(
        ["orders quote", "orders quote --weight heavy"]
    )
    assert missing == (
        2,
        "",
        "orders quote: option '--weight' is required\n"
        "Try 'orders quote --help' for more information.\n",
    )
    assert mistyped == (
        2,
        "",
        "orders quote: invalid float value: 'heavy' for '--weight'\n"
        "Try 'orders quote --help' for more information.\n",
    )


@pytest.mark.asyncio
async def test_a_function_takes_booleans_and_lists_and_reaches_the_workspace():
    wrote, read = await _ran(
        ["orders note --text hi --loud --tags a --tags b", "cat /notes.txt"]
    )
    assert wrote == (0, "", "")
    assert read == (0, "HI a,b\n", "")


@pytest.mark.asyncio
async def test_a_function_is_called_by_a_program_and_by_another_function():
    chained, called = await _ran(
        [
            "orders cheapest --weights 3 --weights 1.5 --weights 2",
            "python3 -c 'print(await mcp__orders__quote(weight=4))'",
        ]
    )
    assert chained == (0, "cheapest is 7.5\n", "")
    assert called == (
        0,
        "{'content': [{'type': 'text', 'text': "
        '\'{"service": "standard", "price": 20}\'}], \'isError\': False, '
        "'structuredContent': {'service': 'standard', 'price': 20}}\n",
        "",
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("runtime", [MontyRuntime, LocalRuntime])
async def test_a_function_gets_the_python_collections_its_signature_declares(
    runtime,
):
    source = '''from typing import Annotated, Any, Literal, Optional, Union
from typing import FrozenSet as Frozen

_args = "kept"


def group(tags: set[str], key: tuple[str, int], ids: tuple[int, ...] = ()):
    """Group tags by key."""
    names = {key: _args}
    return [names[("zone", 3)], sorted(tags.difference({"skip"})), ids + (9,)]


def nested(data: "dict[str, list[tuple[set[int], Frozen[str]] | None]]"):
    """Read nested collections."""
    pair, missing = data["pairs"]
    valid = pair == ({2}, frozenset({"v"}))
    return [valid, isinstance(pair[1], frozenset), missing is None]


def choose(items: set[str] | list[str], value: Annotated[str | set[str], "tag"]):
    """Keep lists when the signature accepts either."""
    return [items, sorted(value) if isinstance(value, set) else value]


def keep(value: set[int] | Any, other: Union[Optional["Any"], tuple[int, ...]]):
    """Keep decoded lists when a union accepts any value."""
    return [value, isinstance(other, list), other]


def distinct(value: set[int] | Literal["empty", 0]):
    """A mixed literal accepts scalars only."""
    return sorted(value.difference({0}))


def unpack(value: Union[set[int], Annotated[list[int] | dict[str, set[int]], "data"]]):
    """Preserve lists and restore sets inside dictionaries."""
    if isinstance(value, dict):
        return sorted(value["items"].difference({0}))
    return value
'''
    ws = Workspace({"/": RAMVFS()}, mode=MountMode.EXEC, machines=[runtime()])
    ws.register_cli("labels", functions_cli(source))
    try:
        for line, answer in [
            (
                "labels group --tags skip --tags '{p}' --tags '{p}' "
                """--key '["zone",3]' --ids 1 --ids 2""",
                ["kept", ["{p}"], [1, 2, 9]],
            ),
            (
                """labels group --no-tags --key '["zone",3]'""",
                ["kept", [], [9]],
            ),
            (
                """labels nested --data '{"pairs":[[[2,2],["v"]],null]}'""",
                [True, True, True],
            ),
            (
                """labels choose --items '["a","a"]' --value b --value b""",
                [["a", "a"], ["b"]],
            ),
            ("""labels choose --items '[]' --value word""", [[], "word"]),
            (
                """labels keep --value '[[1]]' --other '[2,2]'""",
                [[[1]], True, [2, 2]],
            ),
            ("""labels distinct --value '[1,0,1]'""", [1]),
            ("""labels unpack --value '[1,1]'""", [1, 1]),
            ("""labels unpack --value '{"items":[1,0,1]}'""", [1]),
        ]:
            ran = await ws.shell(line)
            assert (ran.exit_code, await ran.stderr_str()) == (0, "")
            assert json.loads(await ran.stdout_str()) == answer
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_an_option_its_kind_cannot_read_fails_the_line_with_status_2():
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[MontyRuntime()]
    )
    ws.register_cli(
        "notes",
        functions_cli(
            'def keep(meta: dict) -> dict:\n    """Keep."""\n    return meta\n'
        ),
    )
    try:
        ran = await ws.shell("notes keep --meta '{bad'")
        assert (ran.exit_code, await ran.stdout_str()) == (2, "")
        assert (await ran.stderr_str()).startswith("keep: --meta: ")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_function_called_outside_a_session_says_it_needs_one():
    built = functions_cli(
        'def ping() -> str:\n    """Ping."""\n    return "x"\n'
    )
    assert built.functions is not None
    (one,) = built.functions.functions
    out, io = await call_function(
        built.functions.source, one, (), NOOPAccessor(), [], [], Context()
    )
    assert out is None
    assert (io.exit_code, io.stderr) == (
        1,
        b"ping: needs a session to run in\n",
    )


@pytest.mark.asyncio
async def test_an_async_function_runs_on_the_hosts_own_python_too():
    ws = Workspace(
        {"/": RAMVFS()}, mode=MountMode.EXEC, machines=[LocalRuntime()]
    )
    ws.register_cli(
        "pings",
        functions_cli(
            'async def ping(n: int) -> int:\n    """Ping."""\n    return n + 1\n'
        ),
    )
    try:
        ran = await ws.shell("pings ping --n 1")
        assert (ran.exit_code, await ran.stdout_str()) == (0, "2\n")
    finally:
        await ws.close()


@pytest.mark.asyncio
async def test_a_function_that_raises_fails_its_line_with_the_traceback():
    (failed,) = await _ran(["orders quote --weight 1 --service nope"])
    assert failed[:2] == (1, "")
    assert failed[2].startswith("Traceback (most recent call last):\n")
    assert failed[2].endswith("KeyError: nope\n")
