import { expect, it } from 'vitest'
import { columnGeneric } from './column.ts'
import { MemoryBudget, runWithMemory } from '../../../io/memory.ts'
import { materialize } from '../../../io/types.ts'
import { MountMode, PathSpec } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import type { Context } from '../../types.ts'
import { specOf } from '../../spec/builtins.ts'
import { parseCommand, parseToKwargs } from '../../spec/parser.ts'

it.each([false, true])('column accepts bytes and streams: %s', async (streamed) => {
  const body = new TextEncoder().encode('a 1\nlong 2\n')
  async function* pieces(): AsyncGenerator<Uint8Array> {
    await Promise.resolve()
    for (const byte of body) yield Uint8Array.of(byte)
  }
  const [out, io] = await columnGeneric(
    [],
    {
      cwd: PathSpec.fromStrPath('/'),
      flags: { table: true },
      stdin: streamed ? pieces() : body,
    } as Context,
    () => {
      throw new Error('no operands')
    },
  )
  expect(new TextDecoder().decode(await materialize(out))).toBe('a     1\nlong  2\n')
  expect(io.exitCode).toBe(0)
})

it('feeds large column operands without host materialization', async () => {
  const block = new TextEncoder().encode(' '.repeat(16383) + '\n')
  let readBytes = 0
  async function* read(): AsyncGenerator<Uint8Array> {
    await Promise.resolve()
    for (let i = 0; i < 2176; i++) {
      readBytes += block.length
      yield block
    }
  }
  await runWithMemory(new MemoryBudget(32 << 20, () => 0), async () => {
    const [out, io] = await columnGeneric(
      [PathSpec.fromStrPath('/f')],
      { cwd: PathSpec.fromStrPath('/'), flags: { table: true }, stdin: null } as Context,
      read,
    )
    expect(await materialize(out)).toEqual(new Uint8Array())
    expect(io.exitCode).toBe(0)
  })
  expect(readBytes).toBe(34 << 20)
})

async function ranColumn(
  words: string[],
  body = 'a 1\nlong 2\n',
): Promise<[string, string, number]> {
  const parsed = parseCommand(specOf('column'), words, '/', 'column')
  const [out, io] = await columnGeneric(
    [],
    {
      cwd: PathSpec.fromStrPath('/'),
      flags: parseToKwargs(parsed),
      stdin: new TextEncoder().encode(body),
    } as Context,
    () => {
      throw new Error('no operands')
    },
  )
  const stdout = new TextDecoder().decode(await materialize(out))
  return [stdout, new TextDecoder().decode(await materialize(io.stderr)), io.exitCode]
}

it.each([
  [['--table', '--table-columns', 'A,B'], 'A     B\na     1\nlong  2\n'],
  [['-t', '-R', '2', '-N', 'A,B'], 'A     B\na     1\nlong  2\n'],
  [['-t', '--table-hide', '1'], '1\n2\n'],
  [['-t', '--table-order', '2'], '1  a\n2  long\n'],
  [['-t', '--table-columns-limit', '1'], 'a 1\nlong 2\n'],
  [['--fillrows', '--output-width', '20'], 'a 1\tlong 2\n'],
  [
    ['--json', '--table-name', 't', '-N', 'A,B'],
    '{\n   "t": [\n      {\n         "a": "a",\n         "b": "1"\n      },{\n         "a": "long",\n         "b": "2"\n      }\n   ]\n}\n',
  ],
])('column reads its table options: %j', async (words, stdout) => {
  expect(await ranColumn(words)).toEqual([stdout, '', 0])
})

it.each([
  [['-c', 'abc'], "column: invalid columns argument: 'abc'\n"],
  [['-N', 'A'], 'column: option --table required for all --table-*\n'],
  [['-t', '-R', '9'], "column: undefined column name '9'\n"],
])('column refuses as the real one does: %j', async (words, stderr) => {
  expect(await ranColumn(words)).toEqual(['', stderr, 1])
})

// Outputs from util-linux 2.41 (debian:stable-slim), each line in a fresh directory.
it.each([
  [
    'for i in 1 2 3 4 5; do echo "r$i v"; done | LINES=3 column -t -e -N a,b',
    'a   b\nr1  v\nr2  v\nr3  v\na   b\nr4  v\nr5  v\n',
    '',
    0,
  ],
  ['seq 26 | column -t -e -N a | grep -n a', '1:a\n26:a\n', '', 0],
  [
    'column -t -x </dev/null; column -J -t -x </dev/null; column -x -J -N a </dev/null; column -t -N a -C name=b </dev/null; column -c x -t -x </dev/null',
    '',
    "column: mutually exclusive arguments: --table --fillrows\ncolumn: mutually exclusive arguments: --json --fillrows\ncolumn: mutually exclusive arguments: --json --fillrows\ncolumn: mutually exclusive arguments: --table-column --table-columns\ncolumn: invalid columns argument: 'x'\n",
    1,
  ],
  [
    "printf 'a b\\n' | column -t -W x -E y; printf 'a b\\n' | column -t -R x -H y; echo $?",
    '1\n',
    "column: undefined column name 'y'\ncolumn: undefined column name 'y'\n",
    0,
  ],
  [
    "printf 'apple pie\\nbanana\\nfig bell xyz\\n' | column -t -R 0; printf 'a b c dddd\\n' | column -t -m -c 30 -N one,two,three,four",
    ' apple   pie  \nbanana        \n   fig  bell  xyz\none    two    three    four   \na      b      c        dddd   \n',
    '',
    0,
  ],
])('answers %s as column does', async (line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data')
    const io = await ws.shell(line)
    const dec = new TextDecoder()
    expect([dec.decode(io.stdout), dec.decode(io.stderr), io.exitCode]).toEqual([
      stdout,
      stderr,
      status,
    ])
  } finally {
    await ws.close()
  }
})
