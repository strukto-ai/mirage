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
import { MountMode, PathSpec } from '../../../types.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { describe, expect, it } from 'vitest'

import type { Context } from '../../types.ts'
import { ensureStream } from '../../../io/stream.ts'
import { IOResult, materialize, type ByteSource } from '../../../io/types.ts'
import { uniqFlags, uniqGeneric } from './uniq.ts'
import { FaultRAM } from '../../../test-utils.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'

const DEC = new TextDecoder()

async function stderrOf(flags: Context['flags']): Promise<[string, number]> {
  const ctx = {
    stdin: new TextEncoder().encode('a\na\nb\n'),
    flags,
    cwd: PathSpec.fromStrPath('/'),
    vfs: { kind: 'ram' } as never,
  } as Context
  const parsed = uniqFlags(flags)
  if (parsed instanceof IOResult) {
    return [DEC.decode(parsed.stderr as Uint8Array), parsed.exitCode]
  }
  const result = await uniqGeneric(parsed, [], ctx, () => {
    throw new Error('paths are empty; the source is stdin')
  })
  if (result === null) throw new Error('uniq returned no result')
  const io = result[1]
  // stderr is null on a run that was not refused, which the prefix cases
  // below are.
  return [DEC.decode((io.stderr ?? new Uint8Array()) as Uint8Array), io.exitCode]
}

// Neither option's candidates share a prefix that spans two values, so
// `uniq --group=p` and `--all-repeated=n` both exit 0 (measured, coreutils
// 9.4). Mirrors test_uniq.py.
describe('uniq accepts an unambiguous prefix', () => {
  it.each([
    ['group', 'p'],
    ['all_repeated', 'n'],
  ])('accepts %s=%s', async (dest, value) => {
    const [stderr, code] = await stderrOf({ [dest]: value })
    expect(stderr).toBe('')
    expect(code).toBe(0)
  })

  it('still refuses an unmatched word', async () => {
    const [stderr] = await stderrOf({ group: 'pp' })
    expect(stderr.split('\n')[0]).toBe("uniq: invalid argument 'pp' for '--group'")
  })
})

// Both of uniq's word-choice refusals name the refused word quoted, so a
// byte outside 0x20-0x7e comes back escaped rather than
// interpolated raw. Rows measured against GNU coreutils 9.4 under
// `LC_ALL=C` with a raw `bytes` argv (`uniq --all-repeated=<w>`,
// `uniq --group=<w>`). Mirrors test_uniq.py.
describe.each([
  ['all_repeated', '--all-repeated'],
  ['group', '--group'],
])('uniq quotes the word its %s clause refuses', (dest, option) => {
  it.each([
    ['xé', 'x\\303\\251'],
    ['x\\', 'x\\\\'],
  ])('escapes %j', async (value, escaped) => {
    const [stderr] = await stderrOf({ [dest]: value })
    expect(stderr.split('\n')[0]).toBe(`uniq: invalid argument '${escaped}' for '${option}'`)
  })
})

// Measured, coreutils 9.4: both refusals append gnulib's candidate list and
// the Try-help line, in GNU's own declaration order -- `--group` lists
// `prepend append separate both`, not the accepted-set order that starts at
// its `separate` default. Mirrors test_uniq.py.
describe('uniq argument refusals carry GNU candidate blocks', () => {
  it.each([
    ['all_repeated', '--all-repeated', ['none', 'prepend', 'separate']],
    ['group', '--group', ['prepend', 'append', 'separate', 'both']],
  ] as const)('lists the %s candidates', async (dest, option, candidates) => {
    const [stderr, code] = await stderrOf({ [dest]: 'x' })
    const listed = candidates.map((word) => `  - '${word}'\n`).join('')
    expect(stderr).toBe(
      `uniq: invalid argument 'x' for '${option}'\n` +
        `Valid arguments are:\n${listed}` +
        "Try 'uniq --help' for more information.\n",
    )
    expect(code).toBe(1)
  })

  it('words an empty --group as ambiguous', async () => {
    const [stderr, code] = await stderrOf({ group: '' })
    expect(stderr.split('\n')[0]).toBe("uniq: ambiguous argument '' for '--group'")
    expect(code).toBe(1)
  })
})

async function run(stdin: ByteSource, flags: Context['flags']) {
  const parsed = uniqFlags(flags)
  if (parsed instanceof IOResult) throw new Error('uniq refused its flags')
  const ctx = { stdin, flags, cwd: PathSpec.fromStrPath('/') }
  const result = await uniqGeneric(parsed, [], ctx, () => {
    throw new Error('no file operand')
  })
  if (result === null) throw new Error('uniq returned no result')
  return result
}

it.each<[Context['flags'], string, string]>([
  [{}, 'a\n', 'a\n'],
  [{ count: true }, 'a\na\nb\n', '      2 a\n'],
  [{ repeated: true }, 'a\na\n', 'a\n'],
  [{ unique: true }, 'a\nb\n', 'a\n'],
  [{ D: true }, 'a\na\n', 'a\na\n'],
  [{ group: 'prepend' }, 'a\n', '\na\n'],
  [{ all_repeated: 'prepend' }, 'a\na\n', '\na\na\n'],
  [{ zero_terminated: true }, 'a\0', 'a\0'],
])('uniq emits before the tail and closes %j', async (flags, data, expected) => {
  let closed = false
  async function* source() {
    await Promise.resolve()
    try {
      yield new TextEncoder().encode(data)
      throw new Error('uniq fetched the tail')
    } finally {
      closed = true
    }
  }
  const [out] = await run(source(), flags)
  const output = ensureStream(out ?? new Uint8Array())[Symbol.asyncIterator]()
  try {
    const first = await output.next()
    if (first.done === true) throw new Error('stream ended before its first output')
    expect(DEC.decode(first.value)).toBe(expected)
  } finally {
    await output.return?.()
  }
  expect(closed).toBe(true)
})

async function* oneByteChunks(data: string): AsyncIterable<Uint8Array> {
  await Promise.resolve()
  for (const byte of new TextEncoder().encode(data)) yield Uint8Array.of(byte)
}

it.each<[Context['flags'], string]>([
  [{ ignore_case: true }, 'A\nb\nC\n'],
  [{ ignore_case: true, group: true, count: 0 }, 'A\na\nA\n\nb\n\nC\nc\n'],
  [{ ignore_case: true, count: true }, '      3 A\n      1 b\n      2 C\n'],
  [{ ignore_case: true, all_repeated: 'separate' }, 'A\na\nA\n\nC\nc\n'],
  [{ ignore_case: true, group: 'both' }, '\nA\na\nA\n\nb\n\nC\nc\n\n'],
])('uniq groups survive one-byte chunks %j', async (flags, expected) => {
  const [out] = await run(oneByteChunks('A\na\nA\nb\nC\nc'), flags)
  expect(DEC.decode(await materialize(out))).toBe(expected)
})

// Outputs from GNU coreutils 9.7 (debian:stable-slim) run as an unprivileged
// user, each line in a fresh directory after a chmod that makes its
// refusals; here the mount refuses the same calls instead. Mirrors test_uniq.py.
it.each([
  [
    [
      ['write', '/d/o', 'EACCES'],
      ['create', '/d/o', 'EACCES'],
    ],
    "mkdir d; printf 'b\\na\\n' > f; uniq f d/o; echo rc=$?",
    'rc=1\n',
    'uniq: d/o: Permission denied\n',
    0,
  ],
] as const)('refuses %j for %s as GNU does', async (faults, line, stdout, stderr, status) => {
  const ws = new Workspace({ '/data': new FaultRAM(faults) }, { mode: MountMode.WRITE })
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

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a fresh
// directory. GNU's option loop checks each count, method word and operand as
// it takes it and stops at the first word getopt refuses, so a bad one typed
// before that word is the one refused; typed after it, or valid, the word is.
// Mirrors test_uniq.py.
it.each([
  [
    'uniq --all-repeated=bogus --nope',
    '',
    "uniq: invalid argument 'bogus' for '--all-repeated'\nValid arguments are:\n  - 'none'\n  - 'prepend'\n  - 'separate'\nTry 'uniq --help' for more information.\n",
    1,
  ],
  [
    'uniq --all-repeated=bogus -D --nope',
    '',
    "uniq: invalid argument 'bogus' for '--all-repeated'\nValid arguments are:\n  - 'none'\n  - 'prepend'\n  - 'separate'\nTry 'uniq --help' for more information.\n",
    1,
  ],
  [
    'uniq --group --nope',
    '',
    "uniq: unrecognized option '--nope'\nTry 'uniq --help' for more information.\n",
    1,
  ],
  [
    'uniq --group -c --nope',
    '',
    "uniq: unrecognized option '--nope'\nTry 'uniq --help' for more information.\n",
    1,
  ],
  [
    'uniq --group= --nope',
    '',
    "uniq: ambiguous argument '' for '--group'\nValid arguments are:\n  - 'prepend'\n  - 'append'\n  - 'separate'\n  - 'both'\nTry 'uniq --help' for more information.\n",
    1,
  ],
  [
    'uniq --group=a --nope',
    '',
    "uniq: unrecognized option '--nope'\nTry 'uniq --help' for more information.\n",
    1,
  ],
  [
    'uniq --group=bogus --group=both',
    '',
    "uniq: invalid argument 'bogus' for '--group'\nValid arguments are:\n  - 'prepend'\n  - 'append'\n  - 'separate'\n  - 'both'\nTry 'uniq --help' for more information.\n",
    1,
  ],
  [
    'uniq --group=bogus --group=both --nope',
    '',
    "uniq: invalid argument 'bogus' for '--group'\nValid arguments are:\n  - 'prepend'\n  - 'append'\n  - 'separate'\n  - 'both'\nTry 'uniq --help' for more information.\n",
    1,
  ],
  [
    'uniq --group=bogus --nope',
    '',
    "uniq: invalid argument 'bogus' for '--group'\nValid arguments are:\n  - 'prepend'\n  - 'append'\n  - 'separate'\n  - 'both'\nTry 'uniq --help' for more information.\n",
    1,
  ],
  [
    'uniq --group=bogus -f',
    '',
    "uniq: invalid argument 'bogus' for '--group'\nValid arguments are:\n  - 'prepend'\n  - 'append'\n  - 'separate'\n  - 'both'\nTry 'uniq --help' for more information.\n",
    1,
  ],
  [
    'uniq --group=bogus -f x',
    '',
    "uniq: invalid argument 'bogus' for '--group'\nValid arguments are:\n  - 'prepend'\n  - 'append'\n  - 'separate'\n  - 'both'\nTry 'uniq --help' for more information.\n",
    1,
  ],
  [
    'uniq --group=both --nope',
    '',
    "uniq: unrecognized option '--nope'\nTry 'uniq --help' for more information.\n",
    1,
  ],
  [
    'uniq --nope --group=bogus',
    '',
    "uniq: unrecognized option '--nope'\nTry 'uniq --help' for more information.\n",
    1,
  ],
  [
    'uniq -D --all-repeated=bogus --nope',
    '',
    "uniq: invalid argument 'bogus' for '--all-repeated'\nValid arguments are:\n  - 'none'\n  - 'prepend'\n  - 'separate'\nTry 'uniq --help' for more information.\n",
    1,
  ],
  [
    'uniq -c --group --nope',
    '',
    "uniq: unrecognized option '--nope'\nTry 'uniq --help' for more information.\n",
    1,
  ],
  ['uniq -f x --group=bogus', '', 'uniq: x: invalid number of fields to skip\n', 1],
  ['uniq -f x --nope', '', 'uniq: x: invalid number of fields to skip\n', 1],
  ['uniq -s x --nope', '', 'uniq: x: invalid number of bytes to skip\n', 1],
  ['uniq -w x --nope', '', 'uniq: x: invalid number of bytes to compare\n', 1],
  [
    'uniq a b c --nope',
    '',
    "uniq: extra operand 'c'\nTry 'uniq --help' for more information.\n",
    1,
  ],
  ['uniq a b c -f x', '', "uniq: extra operand 'c'\nTry 'uniq --help' for more information.\n", 1],
  [
    'touch g1 g2 g3; uniq g* --nope',
    '',
    "uniq: extra operand 'g3'\nTry 'uniq --help' for more information.\n",
    1,
  ],
  [
    'touch g1 g2; uniq g* --nope',
    '',
    "uniq: unrecognized option '--nope'\nTry 'uniq --help' for more information.\n",
    1,
  ],
  [
    "uniq a b '' --nope",
    '',
    "uniq: extra operand ''\nTry 'uniq --help' for more information.\n",
    1,
  ],
  ["printf 'élan\\nÉlan\\nelan\\n' | LC_ALL=C.UTF-8 uniq -s 1", 'élan\n', '', 0],
  ["printf 'éa\\néb\\n' | LC_ALL=C.UTF-8 uniq -w 2", 'éa\néb\n', '', 0],
  ["printf 'abé\\nabè\\n' | LC_ALL=C.UTF-8 uniq -w 3", 'abé\n', '', 0],
  ["printf 'éa\\néb\\n' | uniq -w 2", 'éa\n', '', 0],
  [
    "printf 'x\\343\\200\\200a\\ny\\343\\200\\200b\\n' | LC_ALL=C.UTF-8 uniq -f 1",
    'x　a\ny　b\n',
    '',
    0,
  ],
  ["printf 'a\\na\\nb\\nc\\nc\\n' | uniq -D --all-repeated=prepend", '\na\na\n\nc\nc\n', '', 0],
  ["printf 'a\\na\\nb\\nc\\nc\\n' | uniq --all-repeated=prepend -D", 'a\na\nc\nc\n', '', 0],
  ["printf 'a\\na\\nb\\n' | uniq --group=prepend --group", 'a\na\n\nb\n', '', 0],
  ["printf 'a\\na\\nb\\nc\\nc\\nc\\n' | uniq -D -u", 'a\nc\nc\n', '', 0],
])('answers %s as GNU coreutils does', async (line, stdout, stderr, status) => {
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

// A caller's flags may hold a count as an integer, which uniq's engine reads as
// the digits a line would have typed: one field skipped leaves `a k` and `b k`
// the same line. Mirrors test_uniq.py.
it('reads an integer count as its digits', async () => {
  const parsed = uniqFlags({ skip_fields: 1 })
  if (parsed instanceof IOResult) throw new Error('uniq refused its flags')
  expect(parsed.skip_fields).toBe(1)
  const [stdout] = await run(new TextEncoder().encode('a k\nb k\n'), { skip_fields: 1 })
  expect(DEC.decode(await materialize(stdout))).toBe('a k\n')
})
