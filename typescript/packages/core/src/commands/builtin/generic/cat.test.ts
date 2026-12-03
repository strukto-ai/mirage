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

import { stripSlash } from '../../../utils/slash.ts'
import { describe, expect, it, vi } from 'vitest'
import { IOResult, materialize } from '../../../io/types.ts'
import { ContentType, FileStat, FileType, MountMode, PathSpec } from '../../../types.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import type { Context } from '../../config.ts'
import { efbig } from '../../../errors/fs.ts'
import { catGeneric } from './cat.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

// A first pull that stalls for 2 s, then returns a line.
async function* stalled(): AsyncIterable<Uint8Array> {
  await new Promise((resolve) => setTimeout(resolve, 2000))
  yield ENC.encode('late\n')
}

const FILES: Record<string, string> = {
  '/a.txt': 'a1\na2\na3\n',
  '/b.txt': 'b1\nb2\n',
}

function spec(path: string): PathSpec {
  return new PathSpec({
    vfsPath: stripSlash(path),
    virtual: path,
    directory: path,
    resolved: true,
  })
}

function ctx(): Context {
  return { stdin: null, flags: {}, cwd: PathSpec.fromStrPath('/') } as Context
}

async function* fileStream(path: string, pulled: string[]): AsyncIterable<Uint8Array> {
  await Promise.resolve()
  pulled.push(path)
  yield ENC.encode(FILES[path] ?? '')
}

function statFn(p: PathSpec): Promise<FileStat> {
  return Promise.resolve(
    new FileStat({ name: p.virtual, size: 1, type: FileType.FILE, content: ContentType.TEXT }),
  )
}

describe('catGeneric multi-file streaming', () => {
  it('prints each file in order and leaves the cache to the dispatcher', async () => {
    const pulled: string[] = []
    const result = await catGeneric([spec('/a.txt'), spec('/b.txt')], [], ctx(), statFn, (p) =>
      fileStream(p.virtual, pulled),
    )
    expect(result).not.toBeNull()
    const [stdout] = result ?? [null, new IOResult()]
    expect(DEC.decode(await materialize(stdout))).toBe('a1\na2\na3\nb1\nb2\n')
  })

  it('does not pull the second file when the consumer stops early', async () => {
    const pulled: string[] = []
    const result = await catGeneric([spec('/a.txt'), spec('/b.txt')], [], ctx(), statFn, (p) =>
      fileStream(p.virtual, pulled),
    )
    const [stdout] = result ?? [null]
    const iter = (stdout as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
    const first = await iter.next()
    expect(first.done).toBe(false)
    expect(DEC.decode(first.value as Uint8Array)).toBe('a1\na2\na3\n')
    expect(pulled).toEqual(['/a.txt'])
  })
})

describe('catGeneric without display flags', () => {
  it('hands out the first chunk before the source is asked for the next', async () => {
    const pulled: string[] = []
    async function* chunks(): AsyncIterable<Uint8Array> {
      for (const chunk of ['hel', 'lo\nwo', 'rld\n']) {
        await Promise.resolve()
        pulled.push(chunk)
        yield ENC.encode(chunk)
      }
    }
    const result = await catGeneric([spec('/a.txt')], [], ctx(), statFn, () => chunks())
    const [stdout] = result ?? [null]
    const iter = (stdout as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
    const first = await iter.next()
    expect(DEC.decode(first.value as Uint8Array)).toBe('hel')
    expect(pulled).toEqual(['hel'])
    let rest = ''
    for (let next = await iter.next(); next.done !== true; next = await iter.next()) {
      rest += DEC.decode(next.value)
    }
    expect(rest).toBe('lo\nworld\n')
  })
})

describe('catGeneric per-operand read failure', () => {
  it('reports a read refused past the stat and prints the next file', async () => {
    // A table past its mount's read cap stats fine and refuses the rest of
    // the read; GNU cat keeps what it printed, reports the operand and goes
    // on to the next.
    const result = await catGeneric([spec('/a.txt'), spec('/b.txt')], [], ctx(), statFn, (p) =>
      p.virtual === '/a.txt'
        ? (async function* () {
            await Promise.resolve()
            yield ENC.encode('a1\n')
            throw efbig(p)
          })()
        : fileStream(p.virtual, []),
    )
    const [stdout, io] = result ?? [null, new IOResult()]
    expect(DEC.decode(await materialize(stdout))).toBe('a1\nb1\nb2\n')
    expect(DEC.decode(await materialize(io.stderr))).toBe('cat: /a.txt: File too large\n')
    expect(io.exitCode).toBe(1)
  })
})

describe('displayLines flags', () => {
  async function run(text: string, flags: Record<string, boolean>): Promise<string> {
    const result = await catGeneric(
      [spec('/a.txt')],
      [],
      { ...ctx(), flags } as Context,
      statFn,
      () =>
        (async function* () {
          await Promise.resolve()
          yield ENC.encode(text)
        })(),
    )
    const [stdout] = result ?? [null]
    return DEC.decode(await materialize(stdout))
  }

  it('-v uses caret and meta notation', async () => {
    // TextEncoder emits UTF-8, so \u00ff arrives as the two bytes C3 BF.
    expect(await run('\x01\x7f\u00ff\n', { show_nonprinting: true })).toBe('^A^?M-CM-?\n')
  })

  // Every pull is ready and no line ends, so only the scan's own checkpoint
  // lets the abort timer run.
  it.each(['x', ''])('lets an abort into a ready input of %j pulls', async (piece) => {
    const bytes = ENC.encode(piece)
    async function* ready(): AsyncIterable<Uint8Array> {
      for (let i = 0; i < 2_000_000; i++) {
        await Promise.resolve()
        yield bytes
      }
    }
    const abort = new AbortController()
    const flags = { number: true }
    const result = await catGeneric(
      [],
      [],
      { ...ctx(), flags, stdin: ready(), signal: abort.signal } as Context,
      statFn,
      () => ready(),
    )
    const [stdout] = result ?? [null]
    const timer = setTimeout(() => {
      abort.abort()
    }, 5)
    try {
      await expect(materialize(stdout)).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      clearTimeout(timer)
    }
  })

  // A backend cat calls the scan without the factory's guard, so a pull that
  // stalls must still lose to the abort, and its late line must not print.
  it('ends a stalled pull at the abort', async () => {
    const abort = new AbortController()
    const result = await catGeneric(
      [],
      [],
      { ...ctx(), flags: { number: true }, stdin: stalled(), signal: abort.signal } as Context,
      statFn,
      () => stalled(),
    )
    const [stdout] = result ?? [null]
    const start = performance.now()
    const timer = setTimeout(() => {
      abort.abort()
    }, 5)
    try {
      await expect(materialize(stdout)).rejects.toMatchObject({ name: 'AbortError' })
    } finally {
      clearTimeout(timer)
    }
    expect(performance.now() - start).toBeLessThan(1000)
  })
})

it('stats each operand once while retaining its stream', async () => {
  const stat = vi.fn(statFn)
  const [stdout] = (await catGeneric([spec('/a.txt'), spec('/b.txt')], [], ctx(), stat, (p) =>
    fileStream(p.virtual, []),
  )) ?? [null]
  expect(DEC.decode(await materialize(stdout))).toBe('a1\na2\na3\nb1\nb2\n')
  expect(stat).toHaveBeenCalledTimes(2)
})

// GNU coreutils 9.7 (debian:stable-slim) names the failed read by the operand
// as typed, `/dev/stdin` too, a lone operand as any other. Mirrors test_cat.py.
it.each([
  ['mkdir d; cat /dev/stdin < d; echo rc=$?', 'cat: /dev/stdin: Is a directory\n'],
  ['mkdir d; cat - < d; echo rc=$?', 'cat: -: Is a directory\n'],
])('names a directory on stdin as %s spells it', async (line, stderr) => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('cd /data')
    const io = await ws.shell(line)
    const dec = new TextDecoder()
    expect([dec.decode(io.stdout), dec.decode(io.stderr)]).toEqual(['rc=1\n', stderr])
  } finally {
    await ws.close()
  }
})
