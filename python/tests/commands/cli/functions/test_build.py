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

import pytest

from mirage import MountMode, Workspace
from mirage.commands.cli.functions import FunctionsError, functions_cli
from mirage.commands.cli.functions.call import program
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
    priced = [await orders__quote(weight=weight) for weight in weights]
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


def test_a_call_runs_the_files_text_then_the_function_awaited_when_async():
    quote, cheapest, _ = functions_cli(SOURCE).functions.functions
    assert program("X = 1\n", quote).startswith("X = 1\n\n")
    assert "_said = quote(**_json.loads(_words[1]))" in program("", quote)
    assert "_said = await cheapest(**" in program("", cheapest)


def test_an_argument_no_option_can_carry_is_refused():
    with pytest.raises(FunctionsError) as refused:
        functions_cli("def f(help: str):\n    pass\n")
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
        "  --service SERVICE  standard or express.\n"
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
            "python3 -c 'print(await orders__quote(weight=4))'",
        ]
    )
    assert chained == (0, "cheapest is 7.5\n", "")
    assert called == (
        0,
        "{'content': [{'type': 'text', 'text': "
        '\'{"service": "standard", "price": 20}\'}], \'isError\': False}\n',
        "",
    )


@pytest.mark.asyncio
async def test_a_function_that_raises_fails_its_line_with_the_traceback():
    (failed,) = await _ran(["orders quote --weight 1 --service nope"])
    assert failed[:2] == (1, "")
    assert failed[2].startswith("Traceback (most recent call last):\n")
    assert failed[2].endswith("KeyError: nope\n")
