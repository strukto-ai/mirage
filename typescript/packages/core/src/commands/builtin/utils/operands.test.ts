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
import type { MountView } from '../../../view/types.ts'
import { FileStat, FileType, PathSpec } from '../../../types.ts'
import { eacces, enoent } from '../../../errors/fs.ts'
import { IOResult, materialize, type ByteSource } from '../../../io/types.ts'
import {
  eachOperand,
  errorsFirst,
  inOrder,
  mountPoints,
  namesOutput,
  operandStat,
  perOperand,
  say,
  splitInOrder,
  splitReadable,
} from './operands.ts'
import { mountParentReaddir, mountParentStat } from './wrap.ts'
import { rstripSlash } from '../../../utils/slash.ts'
import { bindCaller, currentCaller, type Caller } from '../../../context/session_context.ts'
import { encodeText } from '../../../shell/bytes.ts'

function spec(virtual: string): PathSpec {
  return PathSpec.fromStrPath(virtual)
}

function statOf(missing: Set<string>): (p: PathSpec) => Promise<FileStat> {
  return (p: PathSpec) => {
    if (missing.has(p.virtual)) return Promise.reject(enoent(p))
    return Promise.resolve({ size: 0 } as FileStat)
  }
}

describe('splitReadable', () => {
  it('keeps order and reports each missing operand', async () => {
    const paths = [spec('/m1.txt'), spec('/f.txt'), spec('/m2.txt')]
    const [readable, err] = await splitReadable(
      paths,
      statOf(new Set(['/m1.txt', '/m2.txt'])),
      'cat',
    )
    expect(readable.map((p) => p.virtual)).toEqual(['/f.txt'])
    expect(err).toBe(
      'cat: /m1.txt: No such file or directory\n' + 'cat: /m2.txt: No such file or directory\n',
    )
  })

  it('returns no stderr when all operands resolve', async () => {
    const [readable, err] = await splitReadable([spec('/f.txt')], statOf(new Set()), 'head')
    expect(readable.map((p) => p.virtual)).toEqual(['/f.txt'])
    expect(err).toBe('')
  })

  it('propagates non-filesystem errors', async () => {
    const stat = () => Promise.reject(new Error('backend broke'))
    await expect(splitReadable([spec('/f.txt')], stat, 'cat')).rejects.toThrow('backend broke')
  })
})

function mountsOf(descendants: string[], hidden: string[] = []): MountView {
  const under = (p: string) => descendants.filter((d) => d.startsWith(`${rstripSlash(p)}/`))
  return {
    descendants: under,
    visibleDescendants: (p) => under(p).filter((d) => !hidden.includes(d)),
    isRoot: (p) => descendants.includes(rstripSlash(p)),
    rootOf: () => '/',
    answers: () => false,
    searchable: () => null,
  }
}

it('skips nested mounts and sorts the first boundaries by code point', () => {
  const mounts = mountsOf(['/a/child/deeper', '/😀', '/a-b', '/a/child', '/a.b/c', '/a', '/\ue000'])
  expect(mountPoints(mounts, '/')).toEqual(['/a', '/a-b', '/a.b/c', '/\ue000', '/😀'])
})

const absentDir = (p: string) => Promise.reject(enoent(spec(p)))
const deniedDir = (p: string) => Promise.reject(eacces(spec(p)))

describe('mountParentReaddir', () => {
  it.each([
    ['/in/out/d', ['a.txt']],
    ['/in/d', []],
    ['/in/round', []],
  ])('lists %s by where its links lead', async (path, names) => {
    // A mount below serves what is under it, but not what a link there leads
    // out of it to, which is this mount's own to list.
    const leads = new Map([
      ['/in/out/d', '/d'],
      ['/in/round', '/in/d'],
    ])
    const mounts = { ...mountsOf(['/in']), landing: (p: string) => leads.get(p) ?? p }
    const rd = mountParentReaddir(() => Promise.resolve(['a.txt']), mounts, '')
    expect(await rd(path)).toEqual(names)
  })

  it('lists a mount parent as empty', async () => {
    const rd = mountParentReaddir(absentDir, mountsOf(['/ghost/deep']), '')
    expect(await rd('/ghost')).toEqual([])
  })

  it('rethrows where no mount sits below', async () => {
    const rd = mountParentReaddir(absentDir, mountsOf(['/ghost/deep']), '')
    await expect(rd('/nope')).rejects.toThrow()
  })

  it('rethrows when the only mount below is hidden', async () => {
    // Answering at all says the directory is there, so the parent of a
    // mount the session may not be told about has to keep reading as
    // absent: keyed on every descendant instead of the visible ones,
    // this returned an empty listing and a recursive search reported an
    // ordinary no-match where every other verb reports ENOENT.
    const rd = mountParentReaddir(absentDir, mountsOf(['/ghost/deep'], ['/ghost/deep']), '')
    await expect(rd('/ghost')).rejects.toThrow()
  })

  it('answers when one of two mounts below is visible', async () => {
    const mounts = mountsOf(['/ghost/deep', '/ghost/seen'], ['/ghost/deep'])
    const rd = mountParentReaddir(absentDir, mounts, '')
    expect(await rd('/ghost')).toEqual([])
  })

  it('passes a readable listing through', async () => {
    const rd = mountParentReaddir(() => Promise.resolve(['a.txt']), mountsOf([]), '')
    expect(await rd('/x')).toEqual(['a.txt'])
  })
})

describe('mountParentStat', () => {
  const absentStat = (p: string): Promise<FileStat> => Promise.reject(enoent(spec(p)))

  it('synthesizes a directory row for a mount parent', async () => {
    const st = mountParentStat(absentStat, mountsOf(['/ghost/deep']))
    const row = await st('/ghost')
    expect(row.name).toBe('ghost')
    expect(row.type).toBe(FileType.DIRECTORY)
    expect(row.size).toBeNull()
  })

  it('rethrows where no mount sits below', async () => {
    const st = mountParentStat(absentStat, mountsOf(['/ghost/deep']))
    await expect(st('/nope')).rejects.toThrow()
  })

  it('rethrows a refusal that is not an absence', async () => {
    const st = mountParentStat(deniedDir, mountsOf(['/ghost/deep']))
    await expect(st('/ghost')).rejects.toThrow()
  })

  it('rethrows when the only mount below is hidden', async () => {
    const st = mountParentStat(absentStat, mountsOf(['/ghost/deep'], ['/ghost/deep']))
    await expect(st('/ghost')).rejects.toThrow()
  })
})

// A path the backend misses but a mount sits under is answered from the
// namespace; with nothing under it, or no namespace stat to ask, or a
// namespace stat that finds nothing either, the backend's miss stands, and a
// failure that is not the file's own propagates.
describe('operandStat', () => {
  const under = (roots: string[]) =>
    ({ visibleDescendants: () => roots, isRoot: () => false }) as unknown as MountView
  const missing = (p: PathSpec) => Promise.reject(enoent(p))
  const row = new FileStat({ name: 'repos', type: FileType.DIRECTORY })

  it('answers a path mounts sit under from the namespace', async () => {
    const found = await operandStat(
      spec('/repos'),
      missing,
      () => Promise.resolve(row),
      under(['/repos/a']),
    )
    expect(found).toBe(row)
  })

  it.each([
    ['nothing is under it', null, under([])],
    ['no namespace stat is given', null, under(['/repos/a'])],
    ['the namespace finds nothing', () => Promise.resolve(null), under(['/repos/a'])],
  ])('keeps the miss when %s', async (_name, statPath, mounts) => {
    await expect(operandStat(spec('/repos'), missing, statPath, mounts)).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('lets a failure that is not the file own propagate', async () => {
    const broken = () => Promise.reject(new Error('backend down'))
    await expect(operandStat(spec('/repos'), broken, null, under(['/a']))).rejects.toThrow(
      'backend down',
    )
  })
})

it('has no mount points without mounts', () => {
  expect(mountPoints(undefined, '/')).toEqual([])
})

// A directory operand of a read command is refused where it stood.
it('refuses a directory operand as one', async () => {
  const stat = (p: PathSpec) =>
    Promise.resolve(new FileStat({ name: p.virtual.slice(1), type: FileType.DIRECTORY }))
  expect(await splitInOrder([spec('/d')], stat, 'cat')).toEqual(['cat: /d: Is a directory\n'])
})

// A line said after streamed stderr lands after all of it.
it('says a line after streamed stderr', async () => {
  async function* streamed(): AsyncIterable<Uint8Array> {
    await Promise.resolve()
    yield new TextEncoder().encode('first\n')
  }
  const io = new IOResult({ stderr: streamed() })
  await say(io, 'second\n')
  expect(new TextDecoder().decode(io.stderr as Uint8Array)).toBe('first\nsecond\n')
})

// With no operand the command reads stdin, empty when there is none; a failed
// operand's line is said where it stood.
it('runs each operand in turn, or stdin without one', async () => {
  const io = new IOResult()
  const seen: Uint8Array[] = []
  const each = async function* (source: ByteSource): AsyncIterable<Uint8Array> {
    const data = await materialize(source)
    seen.push(data)
    yield data
  }
  expect(
    await materialize(
      perOperand(
        [],
        () =>
          (async function* () {
            await Promise.resolve()
            yield* []
          })(),
        null,
        io,
        'cat',
        each,
      ),
    ),
  ).toEqual(new Uint8Array())
  expect(seen).toEqual([new Uint8Array()])
  const stream = async function* (path: PathSpec): AsyncIterable<Uint8Array> {
    await Promise.resolve()
    if (path.virtual === '/gone') throw enoent(path)
    yield new TextEncoder().encode('a\n')
  }
  const line = 'cat: /gone: No such file or directory\n'
  const out = perOperand([spec('/gone'), spec('/a')], stream, null, io, 'cat', each)
  expect(new TextDecoder().decode(await materialize(out))).toBe('a\n')
  expect(io.exitCode).toBe(1)
  expect(new TextDecoder().decode(await materialize(io.stderr))).toBe(line)
})

// A command that prints nothing still says the split's lines, exit 1.
it('says the split lines when the command printed nothing', async () => {
  const [out, io] = await errorsFirst([null, new IOResult()], 'rev: /gone: No such file\n')
  expect([out, io.exitCode, new TextDecoder().decode(io.stderr as Uint8Array)]).toEqual([
    null,
    1,
    'rev: /gone: No such file\n',
  ])
})

// Each operand's output is its name, opened when asked.
class Operands {
  readonly opened: string[] = []
  readonly closed: string[] = []

  readonly open = (name: string): AsyncIterable<Uint8Array> => {
    this.opened.push(name)
    return this.body(name)
  }

  private async *body(name: string): AsyncIterable<Uint8Array> {
    try {
      await Promise.resolve()
      yield encodeText(name)
    } finally {
      this.closed.push(name)
    }
  }
}

describe('inOrder', () => {
  it('opens each operand when the output reaches it', async () => {
    const operands = new Operands()
    const io = new IOResult()
    const line = encodeText('cat: /x: No such file or directory\n')
    const out = inOrder(['a', line, 'b'], io, operands.open)[Symbol.asyncIterator]()
    expect(operands.opened).toEqual([])
    expect((await out.next()).value).toEqual(encodeText('a'))
    expect(operands.opened).toEqual(['a'])
    expect(io.stderr).toBeNull()
    expect((await out.next()).value).toEqual(encodeText('b'))
    expect([operands.opened, operands.closed]).toEqual([['a', 'b'], ['a']])
    expect(io.stderr).toEqual(line)
  })

  // Twin of test_in_order_stopped_early_opens_no_more_and_says_no_later_line:
  // the closed pipe ends the reference's tool before it reaches the later
  // operands, so their lines go unsaid (`cat big missing | head -n 1`).
  it('stopped early opens no more and says no later line', async () => {
    const operands = new Operands()
    const io = new IOResult()
    const out = inOrder(['a', 'b', encodeText('late\n')], io, operands.open)[Symbol.asyncIterator]()
    expect((await out.next()).value).toEqual(encodeText('a'))
    await out.return?.()
    expect([operands.opened, operands.closed]).toEqual([['a'], ['a']])
    expect(io.stderr).toBeNull()
  })

  it('opens an operand as the command that asked', async () => {
    const callers: Caller[] = []
    async function* body(): AsyncIterable<Uint8Array> {
      await Promise.resolve()
      yield encodeText('a')
    }
    const command: Caller = { ...currentCaller() }
    const out = await bindCaller(command, () =>
      Promise.resolve(
        inOrder(['a'], new IOResult(), () => {
          callers.push(currentCaller())
          return body()
        }),
      ),
    )
    const read: Uint8Array[] = []
    for await (const chunk of out) read.push(chunk)
    expect(read).toEqual([encodeText('a')])
    expect(callers).toHaveLength(1)
    expect(callers[0]).toBe(command)
  })
})

// The first item is slow: the quick ones after it end and the next ones start in
// their slots, so the fourth starts while the first still runs.
it('eachOperand takes the next item as soon as a call ends', async () => {
  const started: number[] = []
  let overlapped = false
  const fn = async (item: number): Promise<number> => {
    started.push(item)
    if (item === 0) {
      for (let turn = 0; turn < 200; turn++) {
        if (started.includes(3)) {
          overlapped = true
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
    }
    return item * 10
  }
  expect(await eachOperand([0, 1, 2, 3, 4], fn, 2)).toEqual([0, 10, 20, 30, 40])
  expect(overlapped).toBe(true)
})

// The second item fails first and the first after it, so a loop over the items
// would have met the first item's failure; the third never settles, is told to
// stop once that failure lands, and is no longer waited on.
it('eachOperand throws the first failure in operand order', async () => {
  let third: AbortSignal | undefined
  const fn = async (item: number, stop: AbortSignal): Promise<number> => {
    if (item === 0) {
      for (let turn = 0; turn < 3; turn++) {
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      throw new Error('first')
    }
    if (item === 1) throw new Error('second')
    third = stop
    return new Promise<number>(() => undefined)
  }
  await expect(eachOperand([0, 1, 2], fn)).rejects.toThrow('first')
  expect(third?.aborted).toBe(true)
})

it('counts a pattern as more than one name', () => {
  const glob = new PathSpec({ virtual: '/a*', directory: '/', vfsPath: 'a*', pattern: 'a*' })
  expect(namesOutput([])).toBe(false)
  expect(namesOutput([spec('/a')])).toBe(false)
  expect(namesOutput(['a*'])).toBe(false)
  expect(namesOutput([spec('/a'), 'b'])).toBe(true)
  expect(namesOutput([glob])).toBe(true)
})
