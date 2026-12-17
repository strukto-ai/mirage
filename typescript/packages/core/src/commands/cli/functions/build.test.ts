// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
// ========= Copyright 2026 @ Strukto.AI All Rights Reserved. =========

import { describe, expect, it } from 'vitest'
import { MontyRuntime } from '../../../runtime/python/monty/index.ts'
import { NOOPAccessor } from '../../../accessor/base.ts'
import type { IOResult } from '../../../io/types.ts'
import { MountMode, PathSpec } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { functionsCli } from './build.ts'
import { callFunction, program } from './call.ts'
import { FunctionsError } from './errors.ts'

const SOURCE = `import json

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
`

const DEC = new TextDecoder()

async function ran(lines: string[]): Promise<[number, string, string][]> {
  const ws = new Workspace(
    { '/': new RAMVFS() },
    { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
  )
  ws.registerCli('orders', functionsCli(SOURCE))
  try {
    const answers: [number, string, string][] = []
    for (const line of lines) {
      const io = await ws.shell(line)
      answers.push([io.exitCode, DEC.decode(io.stdout), DEC.decode(io.stderr)])
    }
    return answers
  } finally {
    await ws.close()
  }
}

describe('functionsCli', () => {
  it("makes each function a subcommand and keeps the file's source", () => {
    const cli = functionsCli(SOURCE)
    expect(cli.spec.subcommands.map((node) => node.name)).toEqual(['quote', 'cheapest', 'note'])
    expect(Object.keys(cli.handlers).sort()).toEqual(['cheapest', 'note', 'quote'])
    expect(cli.functions?.source).toBe(SOURCE)
    expect(cli.functions?.functions.map((one) => one.name)).toEqual(['quote', 'cheapest', 'note'])
  })

  it("runs the file's text, then the function, awaited when async", () => {
    const [quote, cheapest] = functionsCli(SOURCE).functions?.functions ?? []
    if (quote === undefined || cheapest === undefined) throw new Error('no functions')
    expect(program('X = 1\n', quote, {}).startsWith('X = 1\n\n')).toBe(true)
    expect(program('', quote, { weight: 2.5 })).toContain(
      '_said = quote(**_json.loads("{\\"weight\\":2.5}"))',
    )
    expect(program('', cheapest, {})).toContain(
      '_said = _asyncio.run(cheapest(**_json.loads("{}")))',
    )
    const own = 'def _json(x):\n    return x\n__said = 1\n'
    expect(program(own, cheapest, {})).toContain(
      '___said = ___asyncio.run(cheapest(**___json.loads("{}")))',
    )
  })

  it('reads no name the file binds but print, and keeps what an argument holds', () => {
    const [quote] = functionsCli(SOURCE).functions?.functions ?? []
    if (quote === undefined) throw new Error('no functions')
    const text = program('argv = []\nstr = int\nisinstance = None\n', quote, {})
    const tail = text.split('isinstance = None\n')[1] ?? ''
    expect(tail).not.toContain('argv')
    expect(tail).not.toContain('isinstance')
    expect(tail).not.toContain('str(')
    const given = { note: '{p} $& "q" \ud800 é' }
    const line =
      program('', quote, given)
        .split('\n')
        .find((one) => one.startsWith('_said = ')) ?? ''
    const literal = line.slice('_said = quote(**_json.loads('.length, -2)
    expect(JSON.parse(JSON.parse(literal) as string)).toEqual(given)
  })

  it('refuses an argument no option can carry', () => {
    const build = (): unknown => functionsCli('def f(help: str):\n    """F."""\n')
    expect(build).toThrow(FunctionsError)
    expect(build).toThrow("function 'f': property 'help' has no option name of its own")
  })

  it('runs a function as its subcommand, with generated help', async () => {
    const [listed, usage, priced, express] = await ran([
      'orders --help',
      'orders quote --help',
      'orders quote --weight 2.5',
      'orders quote --weight 2 --service express',
    ])
    expect(listed).toEqual([
      0,
      'usage: orders [-h] {quote,cheapest,note} ...\n\n' +
        'commands:\n' +
        '  quote     Price a shipment.\n' +
        '  cheapest  Name the cheapest of several shipments, priced as standard.\n' +
        '  note      Write a note to /notes.txt.\n\n' +
        'options:\n' +
        '  -h, --help  Show this help and exit\n\n' +
        'Each subcommand takes its arguments as flags; its --help lists them.\n',
      '',
    ])
    expect(usage).toEqual([
      0,
      'usage: orders quote --weight WEIGHT [--service SERVICE] [-h]\n\n' +
        'Price a shipment.\n\n' +
        'options:\n' +
        '  --weight WEIGHT    Kilograms. (required)\n' +
        '  --service SERVICE  standard or express. (default: "standard")\n' +
        '  -h, --help         Show this help and exit\n',
      '',
    ])
    expect(priced).toEqual([0, '{"service": "standard", "price": 12.5}\n', ''])
    expect(express).toEqual([0, '{"service": "express", "price": 30}\n', ''])
  }, 30_000)

  it('never runs the function for a line its signature refuses', async () => {
    const [missing, mistyped] = await ran(['orders quote', 'orders quote --weight heavy'])
    expect(missing).toEqual([
      2,
      '',
      "orders quote: option '--weight' is required\n" +
        "Try 'orders quote --help' for more information.\n",
    ])
    expect(mistyped).toEqual([
      2,
      '',
      "orders quote: invalid float value: 'heavy' for '--weight'\n" +
        "Try 'orders quote --help' for more information.\n",
    ])
  }, 30_000)

  it('takes booleans and lists, and reaches the workspace', async () => {
    const [wrote, read] = await ran([
      'orders note --text hi --loud --tags a --tags b',
      'cat /notes.txt',
    ])
    expect(wrote).toEqual([0, '', ''])
    expect(read).toEqual([0, 'HI a,b\n', ''])
  }, 30_000)

  it('is called by a program and by another function', async () => {
    const [chained, called] = await ran([
      'orders cheapest --weights 3 --weights 1.5 --weights 2',
      "python3 -c 'print(await mcp__orders__quote(weight=4))'",
    ])
    expect(chained).toEqual([0, 'cheapest is 7.5\n', ''])
    expect(called).toEqual([
      0,
      "{'content': [{'type': 'text', 'text': '{\"service\": \"standard\", \"price\": 20}'}], 'isError': False, 'structuredContent': {'service': 'standard', 'price': 20}}\n",
      '',
    ])
  }, 30_000)

  it('passes Python collections according to the function signature', async () => {
    const source = `from typing import Annotated, Any, Literal, Optional, Union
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
`
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    ws.registerCli('labels', functionsCli(source))
    try {
      for (const [line, answer] of [
        [
          `labels group --tags skip --tags '{p}' --tags '{p}' --key '["zone",3]' --ids 1 --ids 2`,
          ['kept', ['{p}'], [1, 2, 9]],
        ],
        [`labels group --no-tags --key '["zone",3]'`, ['kept', [], [9]]],
        [`labels nested --data '{"pairs":[[[2,2],["v"]],null]}'`, [true, true, true]],
        [`labels choose --items '["a","a"]' --value b --value b`, [['a', 'a'], ['b']]],
        [`labels choose --items '[]' --value word`, [[], 'word']],
        [`labels keep --value '[[1]]' --other '[2,2]'`, [[[1]], true, [2, 2]]],
        [`labels distinct --value '[1,0,1]'`, [1]],
        [`labels unpack --value '[1,1]'`, [1, 1]],
        [`labels unpack --value '{"items":[1,0,1]}'`, [1]],
      ] as const) {
        const io = await ws.shell(line)
        expect([io.exitCode, DEC.decode(io.stderr)]).toEqual([0, ''])
        expect(JSON.parse(DEC.decode(io.stdout))).toEqual(answer)
      }
    } finally {
      await ws.close()
    }
  })

  it('fails its line with the traceback when the function raises', async () => {
    const [failed] = await ran(['orders quote --weight 1 --service nope'])
    expect(failed?.slice(0, 2)).toEqual([1, ''])
    expect(failed?.[2].startsWith('Traceback (most recent call last):\n')).toBe(true)
    expect(failed?.[2].endsWith('KeyError: nope\n')).toBe(true)
  }, 30_000)

  it('fails a line whose option its kind cannot read with status 2', async () => {
    const ws = new Workspace(
      { '/': new RAMVFS() },
      { mode: MountMode.EXEC, machines: [new MontyRuntime()] },
    )
    ws.registerCli(
      'notes',
      functionsCli('def keep(meta: dict) -> dict:\n    """Keep."""\n    return meta\n'),
    )
    try {
      const said = await ws.shell("notes keep --meta '{bad'")
      expect([said.exitCode, DEC.decode(said.stdout)]).toEqual([2, ''])
      expect(DEC.decode(said.stderr).startsWith('keep: --meta: ')).toBe(true)
    } finally {
      await ws.close()
    }
  }, 30_000)

  it('says a function called outside a session needs one', async () => {
    const built = functionsCli('def ping() -> str:\n    """Ping."""\n    return "x"\n')
    const one = built.functions?.functions[0]
    if (built.functions === null || one === undefined) throw new Error('no function')
    const [out, io] = (await callFunction(
      built.functions.source,
      one,
      [],
      new NOOPAccessor(),
      [],
      [],
      {
        stdin: null,
        flags: {},
        cwd: PathSpec.fromStrPath('/'),
      },
    )) as [Uint8Array | null, IOResult]
    expect(out).toBeNull()
    expect([io.exitCode, DEC.decode(io.stderr as Uint8Array)]).toEqual([
      1,
      'ping: needs a session to run in\n',
    ])
  })
})
