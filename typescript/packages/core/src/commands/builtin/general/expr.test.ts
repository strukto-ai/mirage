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

import { readFileSync } from 'node:fs'
import { decodeText } from '../../../shell/bytes.ts'
import { describe, expect, it } from 'vitest'
import { materialize } from '../../../io/types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { MountMode, PathSpec } from '../../../types.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { GENERAL_EXPR, exprEval } from './expr.ts'

type Word = string | { hex: string }

function argv(words: Word[]): string[] {
  return words.map((word) =>
    typeof word === 'string' ? word : decodeText(Buffer.from(word.hex.replaceAll(' ', ''), 'hex')),
  )
}

const CASES = JSON.parse(
  readFileSync(
    new URL('../../../../../../../integ/fixtures/commands/expr.json', import.meta.url),
    'utf8',
  ),
) as {
  values: [words: string[], out: string, code: number][]
  errors: [words: Word[], message: string][]
  bytes: [words: Word[], hexOutput: string, code: number][]
  shell: [line: string, out: string, err: string, code: number][]
}

const DEC = new TextDecoder()
const BEYOND_FLOAT = '1' + '0'.repeat(320)

async function runExprBytes(texts: string[]) {
  const cmd = GENERAL_EXPR[0]
  if (!cmd) throw new Error('expr not registered')
  const result = await cmd.fn(new RAMVFS().accessor, [], texts, {
    flags: {},
    stdin: null,
    cwd: PathSpec.fromStrPath('/'),
  })
  if (!result) throw new Error('expr returned no result')
  const [stdout, io] = result
  return { out: await materialize(stdout), err: await io.stderrStr(), exitCode: io.exitCode }
}

async function runExpr(texts: string[]) {
  const { out, err, exitCode } = await runExprBytes(texts)
  return { out: DEC.decode(out), err, exitCode }
}

async function expectValue(texts: string[], out: string, exitCode: number): Promise<void> {
  expect(await runExpr(texts), JSON.stringify(texts)).toEqual({
    out: out + '\n',
    err: '',
    exitCode,
  })
}

async function expectRefusal(texts: string[], err: string): Promise<void> {
  expect(await runExpr(texts), JSON.stringify(texts)).toEqual({
    out: '',
    err: err + '\n',
    exitCode: 2,
  })
}

describe('GNU expr in the C locale', () => {
  it.each(CASES.values)('evaluates %j', expectValue)
  it.each(CASES.errors)('refuses %j', (words, message) => expectRefusal(argv(words), message))

  it.each(CASES.bytes)('writes the exact bytes for %j', async (words, hexOutput, code) => {
    const result = await runExprBytes(argv(words))
    const expected = [...Buffer.from(hexOutput.replaceAll(' ', ''), 'hex'), 0x0a]
    expect([...result.out]).toEqual(expected)
    expect(result.exitCode).toBe(code)
  })
})

it('compares an operand past every float as a number', async () => {
  // The decisive rows: a float64 read answered these upside down,
  // because `Infinity` is not an integer operand and the comparison
  // quietly became a byte-order string compare.
  await expectValue(['2', '<', BEYOND_FLOAT], '1', 0)
  await expectValue(['2', '>', BEYOND_FLOAT], '0', 1)
  await expectValue([BEYOND_FLOAT, '>', '2'], '1', 0)
  await expectValue(['-' + BEYOND_FLOAT, '<', '2'], '1', 0)
})

it('does arithmetic on an operand past every float', async () => {
  await expectValue([BEYOND_FLOAT, '+', '0'], BEYOND_FLOAT, 0)
  await expectValue([BEYOND_FLOAT, '%', '7'], '2', 0)
})

it('clamps a substr length past every float', async () => {
  await expectValue(['substr', 'abcde', '1', BEYOND_FLOAT], 'abcde', 0)
  await expectValue(['substr', 'abcde', BEYOND_FLOAT, '1'], '', 1)
})

it('is arbitrary precision past the python twin`s conversion cap', async () => {
  // CPython caps a base-10 int/str conversion at 4300 digits and the
  // twin chunks around it; a `bigint` has no cap, so these rows exist to
  // pin that the two hosts answer alike. Mirrored in test_expr.py.
  const over = '1' + '0'.repeat(4300)
  await expectValue([over, '+', '0'], over, 0)
  await expectValue(['2', '<', '1' + '0'.repeat(8000)], '1', 0)
  await expectValue(['-' + '9'.repeat(4301), '<', '2'], '1', 0)
  await expectValue([over, '%', '7'], '4', 0)
  await expectValue(['1' + '0'.repeat(8000), '%', '7'], '2', 0)
})

it('renders a result wider than that cap in full', async () => {
  // The product is 4400 digits, over the cap even though neither
  // operand is, so the twin has to chunk the OUTPUT side too.
  const nines = '9'.repeat(2200)
  const { out, exitCode } = await runExpr([nines, '*', nines])
  expect([out.length, exitCode]).toEqual([4401, 0])
  expect(out.endsWith('1\n')).toBe(true)
})

it('counts any run of zeros as false, not just the character zero', async () => {
  expect(
    await Promise.all(
      ['', '0', '00', '-0', '-000'].map(async (value) => (await exprEval(['+', value]))[1] === 1),
    ),
  ).toEqual([true, true, true, true, true])
  expect(
    await Promise.all(
      ['-', '1', '0a', '00 '].map(async (value) => (await exprEval(['+', value]))[1] === 1),
    ),
  ).toEqual([false, false, false, false])
})

it('refuses nesting past our own limit, which GNU does not declare', async () => {
  const deep = (levels: number): string[] => [
    ...Array<string>(levels).fill('('),
    '1',
    ...Array<string>(levels).fill(')'),
  ]
  await expectValue(deep(64), '1', 0)
  await expectRefusal(deep(65), 'expr: expression nesting too deep (limit 64)')
})

it('reads a chain of two thousand keywords', async () => {
  // GNU 9.7: each `length` reads the next as its operand, at any length of
  // chain. Mirrors test_expr.py.
  const chain: string[] = Array.from({ length: 2000 }, () => 'length')
  await expectValue([...chain, 'abc'], '1', 0)
  await expectValue(['substr', ...chain, 'abcdef', '1', '1'], '1', 0)
  await expectValue([...chain.slice(1), '+', 'length'], '1', 0)
  await expectRefusal([...chain, 'length'], "expr: syntax error: missing argument after 'length'")
})

it('reports zero expression words as a missing operand, with a hint', async () => {
  // The only diagnostic with a second line, and the only one that is
  // not a `syntax error`.
  expect(await runExpr([])).toEqual({
    out: '',
    err: "expr: missing operand\nTry 'expr --help' for more information.\n",
    exitCode: 2,
  })
})

describe('expr through the shell', () => {
  function makeWs(): Workspace {
    const ram = new RAMVFS()
    return new Workspace({ '/ram': ram }, { mode: MountMode.WRITE })
  }

  it.each(CASES.shell)('%s', async (line, out, err, exitCode) => {
    const ws = makeWs()
    const io = await ws.shell(line)
    expect([io.stdoutText, io.stderrText, io.exitCode]).toEqual([out, err, exitCode])
    await ws.close()
  })

  it('writes the bytes a split character leaves', async () => {
    // The whole way through the shell: `substr` cut the first character
    // in half, so stdout is one invalid byte and not a replacement
    // character. GNU writes `a9 c3` here.
    const ws = makeWs()
    const io = await ws.shell('expr substr \u00e9\u00e9 2 2')
    expect([...io.stdout]).toEqual([0xa9, 0xc3, 0x0a])
    expect(io.exitCode).toBe(0)
    await ws.close()
  })
})
