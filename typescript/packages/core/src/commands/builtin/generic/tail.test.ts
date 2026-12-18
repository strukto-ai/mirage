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
import { CHUNK_SIZE } from '../../../io/cooperative.ts'
import { MemoryExhausted } from '../../../io/errors.ts'
import { MemoryBudget, runWithMemory } from '../../../io/memory.ts'
import { type ByteSource, IOResult, materialize } from '../../../io/types.ts'
import {
  DEFAULT_READ_TTL,
  FileStat,
  FileType,
  MountMode,
  PathSpec,
  ReadPolicy,
} from '../../../types.ts'
import type { CommandFnResult, Context } from '../../config.ts'
import { eacces, efbig, enoent } from '../../../errors/fs.ts'
import { mountKey } from '../../../utils/key_prefix.ts'
import { held, NameLost, parseFlags, tailGeneric as generic, type FollowFlags } from './tail.ts'
import type { FlagValue } from '../../spec/types.ts'
import type { Handed } from '../../../vfs/types.ts'
import { record, startOp } from '../../../observe/context.ts'
import { Channel } from '../../../shell/console/index.ts'
import type { JobHandle } from '../../../execution/job/handle.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import { stderrStr, stdoutStr } from '../../../../tests/workspace/fixtures/workspace_fixture.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

type Operands<T> = T extends [unknown, ...infer R] ? R : never

// tail as its builder runs it: the options read first, a refusal returned.
async function tailGeneric(
  ...args: Operands<Parameters<typeof generic>>
): Promise<CommandFnResult> {
  const parsed = parseFlags(args[2].flags)
  if (parsed instanceof IOResult) return [null, parsed]
  return generic(parsed, ...args)
}

function spec(path: string): PathSpec {
  return new PathSpec({
    virtual: path,
    directory: '/d',
    resolved: true,
    vfsPath: mountKey(path, ''),
  })
}

function ctx(flags: Record<string, string | boolean>, signal?: AbortSignal): Context {
  return {
    stdin: null,
    flags,
    cwd: PathSpec.fromStrPath('/'),
    signal,
  } as unknown as Context
}

const bytesOf = (body: Uint8Array | null | undefined): Uint8Array => body ?? new Uint8Array()

// A fake mount whose files the test grows between polls.
class Growing {
  // A null entry is a directory.
  constructor(
    readonly data: Map<string, Uint8Array | null>,
    readonly sized = true,
  ) {}
  wholeReads = 0
  ranged = 0
  windows: (number | null)[] = []
  stat = (p: PathSpec): Promise<FileStat> => {
    const data = this.data.get(p.virtual)
    if (data === undefined) {
      const err = new Error('ENOENT') as Error & { code: string }
      err.code = 'ENOENT'
      return Promise.reject(err)
    }
    if (data === null) {
      return Promise.resolve(
        new FileStat({ name: p.virtual.split('/').pop() ?? '', type: FileType.DIRECTORY }),
      )
    }
    return Promise.resolve(
      new FileStat({
        name: p.virtual.split('/').pop() ?? '',
        size: this.sized ? data.byteLength : null,
        type: FileType.FILE,
      }),
    )
  }
  stream = async function* (this: Growing, p: PathSpec): AsyncIterable<Uint8Array> {
    await Promise.resolve()
    this.wholeReads++
    yield bytesOf(this.data.get(p.virtual))
  }.bind(this)
  readRange = async function* (
    this: Growing,
    p: PathSpec,
    offset: number,
    size: number | null,
  ): AsyncIterable<Uint8Array> {
    await Promise.resolve()
    this.windows.push(size)
    const window = bytesOf(this.data.get(p.virtual)).slice(
      offset,
      size === null ? undefined : offset + size,
    )
    this.ranged += window.byteLength
    yield window
  }.bind(this)
  set(path: string, text: string): void {
    this.data.set(path, ENC.encode(text))
  }
  append(path: string, text: string): void {
    const prior = this.data.get(path) ?? new Uint8Array()
    const added = ENC.encode(text)
    const out = new Uint8Array(prior.byteLength + added.byteLength)
    out.set(prior, 0)
    out.set(added, prior.byteLength)
    this.data.set(path, out)
  }
}

// A fake with no ranged read whose whole read is a stream of CHUNK_SIZE
// pieces, and a dispatcher over it that records what each poll asks for.
class Streamed extends Growing {
  readonly asked: Record<string, unknown>[] = []
  override stream = async function* (this: Streamed, p: PathSpec): AsyncIterable<Uint8Array> {
    this.wholeReads++
    const body = bytesOf(this.data.get(p.virtual))
    for (let at = 0; at < body.byteLength; at += CHUNK_SIZE) {
      await Promise.resolve()
      yield body.subarray(at, at + CHUNK_SIZE)
    }
  }.bind(this)
  dispatch = async (
    name: string,
    p: PathSpec,
    _args?: readonly unknown[],
    kwargs: Record<string, unknown> = {},
  ): Promise<[unknown, IOResult]> => {
    if (name === 'stat') return [await this.stat(p), new IOResult()]
    this.asked.push(kwargs)
    return [this.stream(p), new IOResult()]
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

async function drainFor(
  source: AsyncIterable<Uint8Array>,
  ms: number,
  abort: AbortController,
): Promise<string> {
  const chunks: Uint8Array[] = []
  const drain = (async () => {
    for await (const chunk of source) chunks.push(chunk)
  })()
  await sleep(ms)
  abort.abort()
  await drain
  return chunks.map((c) => DEC.decode(c)).join('')
}

function followOpts(abort: AbortController, extra: Record<string, string | boolean> = {}): Context {
  return ctx({ follow: true, sleep_interval: '0.02', ...extra }, abort.signal)
}

describe('tail -n', () => {
  async function lastLines(parts: string[], lines: string, flag = 'lines'): Promise<string[]> {
    const encoder = new TextEncoder()
    async function* source(): AsyncIterable<Uint8Array> {
      for (const part of parts) {
        await Promise.resolve()
        yield encoder.encode(part)
      }
    }
    const ctx = { stdin: source(), flags: { [flag]: lines }, cwd: PathSpec.fromStrPath('/') }
    const result = await tailGeneric(
      [],
      [],
      ctx as Context,
      () => {
        throw new Error('stdin only')
      },
      () => Promise.reject(new Error('stdin only')),
    )
    const [stdout] = result as [AsyncIterable<Uint8Array>, IOResult]
    const pieces: string[] = []
    for await (const piece of stdout) pieces.push(new TextDecoder().decode(piece))
    return pieces
  }

  // A piece per line costs a pipe a turn of the loop per line.
  it('writes the last lines in one piece', async () => {
    expect(await lastLines(['1\n', '2\n', '3\n', '4\n', '5'], '2')).toEqual(['4\n5'])
  })

  // tail holds every byte it may still print, and nothing downstream sees
  // those bytes until the input ends, so only tail can count them. lastLines
  // collects the pieces and checks nothing: materialize checks the budget
  // itself, refuses the nine bytes below, and passes this test for a tail
  // that stopped counting.
  it('counts what it keeps against the memory budget', async () => {
    const memory = new MemoryBudget(8, () => 0)
    const parts = ['ab\n', 'cd\n', 'ef\n', 'gh']
    expect(await runWithMemory(memory, () => lastLines(parts, '1'))).toEqual(['gh'])
    await expect(
      runWithMemory(memory, () => lastLines(['abcd', 'efgh', 'i'], '1')),
    ).rejects.toThrow(MemoryExhausted)
  })

  // The same for the -c window, collected by lastLines for the same reason.
  it('counts a -c window against the memory budget', async () => {
    const memory = new MemoryBudget(8, () => 0)
    await expect(
      runWithMemory(memory, () => lastLines(['abcd', 'efgh', 'i'], '100', 'bytes')),
    ).rejects.toThrow(MemoryExhausted)
  })
})

describe('tail -f -s inf', () => {
  // GNU accepts `-s inf` (xstrtod passes and `0 <= inf`), so the value is
  // legal and the wait has to be genuinely indefinite. `setTimeout` holds a
  // 32-bit signed delay, so an unguarded `inf * 1000` makes Node warn and
  // clamp to 1ms, which polls the backend continuously and picks the growth
  // up -- the opposite of waiting. Python's `asyncio.sleep(inf)` waits, and
  // `test_follow_infinite_interval_never_polls` is its guard.
  it('never polls, so growth is not picked up, and aborts cleanly', async () => {
    const fs = new Growing(new Map())
    fs.set('/d/log', 'l1\nl2\n')
    const abort = new AbortController()
    const result = await tailGeneric(
      [spec('/d/log')],
      [],
      followOpts(abort, { sleep_interval: 'inf' }),
      fs.stream,
      fs.stat,
      fs.readRange,
    )
    const [stream, io] = result as [AsyncIterable<Uint8Array>, IOResult]
    const grower = (async () => {
      await sleep(40)
      fs.append('/d/log', 'l3\n')
      await sleep(40)
      fs.append('/d/log', 'l4\n')
    })()
    const text = await drainFor(stream, 250, abort)
    await grower
    expect(text).toBe('l1\nl2\n')
    expect(io.exitCode).toBe(0)
  })
})

describe('tail -f', () => {
  it('prints what a file gains and notes truncation', async () => {
    const fs = new Growing(new Map())
    fs.set('/d/log', 'l1\nl2\n')
    const abort = new AbortController()
    const result = await tailGeneric(
      [spec('/d/log')],
      [],
      followOpts(abort),
      fs.stream,
      fs.stat,
      fs.readRange,
    )
    const [stream, io] = result as [AsyncIterable<Uint8Array>, IOResult]
    const grower = (async () => {
      await sleep(60)
      fs.append('/d/log', 'l3\n')
      await sleep(60)
      fs.set('/d/log', 'z\n')
      await sleep(60)
      fs.append('/d/log', 'y\n')
    })()
    const text = await drainFor(stream, 350, abort)
    await grower
    expect(text).toBe('l1\nl2\nl3\nz\ny\n')
    expect(DEC.decode(io.stderr as Uint8Array)).toBe('tail: /d/log: file truncated\n')
    expect(io.exitCode).toBe(0)
  })

  it('reads a size-unknown file from where it left off', async () => {
    const fs = new Growing(new Map(), false)
    fs.set('/d/log', 'a\n')
    const abort = new AbortController()
    const [stream, io] = (await tailGeneric(
      [spec('/d/log')],
      [],
      followOpts(abort),
      fs.stream,
      fs.stat,
      fs.readRange,
    )) as [AsyncIterable<Uint8Array>, IOResult]
    const grower = (async () => {
      await sleep(60)
      fs.append('/d/log', 'b\n')
      await sleep(60)
      fs.set('/d/log', 'z\n')
    })()
    const text = await drainFor(stream, 250, abort)
    await grower
    expect(text).toBe('a\nb\nz\n')
    expect(DEC.decode(io.stderr as Uint8Array)).toBe('tail: /d/log: file truncated\n')
    expect(fs.wholeReads).toBe(1)
  })

  // With no ranged read a poll reads the file whole, but as a stream it skips
  // through: what it prints comes a chunk at a time, never the file joined,
  // and a truncation is still noticed.
  it.each([
    [true, false],
    [false, false],
    [true, true],
    [false, true],
  ])(
    'streams a backend with no range past what it showed (sized %s, dispatched %s)',
    async (sized, dispatched) => {
      const fs = new Streamed(new Map(), sized)
      fs.set('/d/log', 'a\n')
      const abort = new AbortController()
      const opts = followOpts(abort)
      const context = dispatched
        ? ({ ...opts, vfs: { dispatch: fs.dispatch } } as unknown as Context)
        : opts
      const [stream, io] = (await tailGeneric(
        [spec('/d/log')],
        [],
        context,
        fs.stream,
        fs.stat,
      )) as [AsyncIterable<Uint8Array>, IOResult]
      const big = 'x'.repeat(3 * CHUNK_SIZE) + '\n'
      const pieces: number[] = []
      const watched = (async function* () {
        for await (const chunk of stream) {
          pieces.push(chunk.byteLength)
          yield chunk
        }
      })()
      const grower = (async () => {
        await sleep(60)
        fs.append('/d/log', big)
        await sleep(80)
        fs.set('/d/log', 'z\n')
      })()
      const text = await drainFor(watched, 300, abort)
      await grower
      expect(text).toBe('a\n' + big + 'z\n')
      expect(DEC.decode(io.stderr as Uint8Array)).toBe('tail: /d/log: file truncated\n')
      expect(Math.max(...pieces)).toBeLessThanOrEqual(CHUNK_SIZE)
      for (const asked of fs.asked) {
        expect(asked).toEqual({ filetype: null, direct: true, stream: true })
      }
      expect(fs.asked.length).toBe(dispatched ? fs.wholeReads - 1 : 0)
    },
  )

  it.each([true, false])('streams a ranged poll a chunk at a time (sized %s)', async (sized) => {
    // A backend that reads windows answers a poll with what the file
    // gained, which goes out as it is read, never joined first.
    const fs = new Growing(new Map(), sized)
    fs.set('/d/log', 'a\n')
    const abort = new AbortController()
    const [stream, io] = (await tailGeneric(
      [spec('/d/log')],
      [],
      followOpts(abort),
      fs.stream,
      fs.stat,
      fs.readRange,
    )) as [AsyncIterable<Uint8Array>, IOResult]
    const big = 'x'.repeat(3 * CHUNK_SIZE) + '\n'
    const pieces: number[] = []
    const watched = (async function* () {
      for await (const chunk of stream) {
        pieces.push(chunk.byteLength)
        yield chunk
      }
    })()
    const grower = (async () => {
      await sleep(60)
      fs.append('/d/log', big)
      await sleep(80)
      fs.set('/d/log', 'z\n')
    })()
    const text = await drainFor(watched, 300, abort)
    await grower
    expect(text).toBe('a\n' + big + 'z\n')
    expect(DEC.decode(io.stderr as Uint8Array)).toBe('tail: /d/log: file truncated\n')
    expect(Math.max(...pieces)).toBeLessThanOrEqual(CHUNK_SIZE)
  })

  it.each([true, false])('reads a large gain a window at a time (sized %s)', async (sized) => {
    // A poll asks a ranged backend for a window at a time, so a burst the
    // file gained is never one read of all of it.
    const fs = new Growing(new Map(), sized)
    fs.set('/d/log', 'a\n')
    const abort = new AbortController()
    const [stream] = (await tailGeneric(
      [spec('/d/log')],
      [],
      followOpts(abort),
      fs.stream,
      fs.stat,
      fs.readRange,
    )) as [AsyncIterable<Uint8Array>, IOResult]
    const big = 'x'.repeat(5 << 19) + '\n'
    const grower = (async () => {
      await sleep(60)
      fs.append('/d/log', big)
    })()
    const text = await drainFor(stream, 300, abort)
    await grower
    expect(text).toBe('a\n' + big)
    expect(fs.windows.every((size) => size !== null && size <= 1 << 20)).toBe(true)
  })

  it('reads only the end of a file for its first print', async () => {
    const fs = new Growing(new Map())
    fs.set('/d/log', 'x'.repeat(8 << 20) + '\nlast\n')
    const abort = new AbortController()
    const [stream] = (await tailGeneric(
      [spec('/d/log')],
      [],
      followOpts(abort, { lines: '1' }),
      fs.stream,
      fs.stat,
      fs.readRange,
    )) as [AsyncIterable<Uint8Array>, IOResult]
    const grower = (async () => {
      await sleep(50)
      fs.append('/d/log', 'more\n')
    })()
    const text = await drainFor(stream, 150, abort)
    await grower
    expect(text).toBe('last\nmore\n')
    expect(fs.wholeReads).toBe(0)
    expect(fs.ranged).toBeLessThan(1 << 20)
  })

  it.each([{ lines: '0' }, { bytes: '0' }])(
    'prints only what the file gains under a zero count %o',
    async (count) => {
      const fs = new Growing(new Map(), false)
      fs.set('/d/log', 'old\n')
      const abort = new AbortController()
      const [stream] = (await tailGeneric(
        [spec('/d/log')],
        [],
        followOpts(abort, count),
        fs.stream,
        fs.stat,
        fs.readRange,
      )) as [AsyncIterable<Uint8Array>, IOResult]
      const grower = (async () => {
        await sleep(60)
        fs.append('/d/log', 'new\n')
      })()
      const text = await drainFor(stream, 200, abort)
      await grower
      expect(text).toBe('new\n')
    },
  )

  it('closes the first read when its reader stops at the header', async () => {
    const fs = new Growing(new Map())
    fs.set('/d/log', 'a\nb\n')
    const closed: string[] = []
    async function* read(p: PathSpec): AsyncIterable<Uint8Array> {
      try {
        await Promise.resolve()
        yield ENC.encode('a\n')
        yield ENC.encode('b\n')
      } finally {
        closed.push(p.virtual)
      }
    }
    const abort = new AbortController()
    const [stream] = (await tailGeneric(
      [spec('/d/log')],
      [],
      followOpts(abort, { lines: '+1', verbose: true }),
      read,
      fs.stat,
    )) as [AsyncIterable<Uint8Array>, IOResult]
    const output = stream[Symbol.asyncIterator]()
    const first = await output.next()
    expect(DEC.decode(first.value as Uint8Array)).toMatch(/^==> /)
    await output.return?.()
    expect(closed).toEqual(['/d/log'])
  })

  it('reports a first print that fails partway', async () => {
    // A count of lines to skip reports the read error and drops the file;
    // under -n +1 the same error ends tail (see the next test).
    const fs = new Growing(new Map())
    fs.set('/d/log', 'a\nb\n')
    async function* read(p: PathSpec): AsyncIterable<Uint8Array> {
      await Promise.resolve()
      yield ENC.encode('a\nb\n')
      throw efbig(p)
    }
    const abort = new AbortController()
    const [stream, io] = (await tailGeneric(
      [spec('/d/log')],
      [],
      followOpts(abort, { lines: '+2' }),
      read,
      fs.stat,
    )) as [AsyncIterable<Uint8Array>, IOResult]
    expect(await drainFor(stream, 100, abort)).toBe('b\n')
    expect(DEC.decode(io.stderr as Uint8Array)).toBe(
      "tail: error reading '/d/log': File too large\ntail: no files remaining\n",
    )
  })

  it.each([{ lines: '+1' }, { bytes: '+1' }])(
    'ends at a read error in a one-pass print (%o)',
    async (count) => {
      // GNU reads a byte count, or -n +1, in one pass, and a read error there
      // exits 1 at once: the next operand never prints and nothing is
      // followed, so no `no files remaining` either.
      const fs = new Growing(new Map())
      fs.set('/d/log', 'a\n')
      fs.set('/d/other', 'other\n')
      async function* read(p: PathSpec): AsyncIterable<Uint8Array> {
        await Promise.resolve()
        if (p.virtual === '/d/log') {
          yield ENC.encode('a\n')
          throw efbig(p)
        }
        yield ENC.encode('other\n')
      }
      const abort = new AbortController()
      const [stream, io] = (await tailGeneric(
        [spec('/d/log'), spec('/d/other')],
        [],
        followOpts(abort, count),
        read,
        fs.stat,
      )) as [AsyncIterable<Uint8Array>, IOResult]
      expect(await drainFor(stream, 100, abort)).toBe('==> /d/log <==\na\n')
      expect(DEC.decode(io.stderr as Uint8Array)).toBe(
        "tail: error reading '/d/log': File too large\n",
      )
      expect(io.exitCode).toBe(1)
    },
  )

  it('prints a repeated operand once per occurrence', async () => {
    const fs = new Growing(new Map())
    fs.set('/d/f', 'l1\n')
    const abort = new AbortController()
    const [stream] = (await tailGeneric(
      [spec('/d/f'), spec('/d/f')],
      [],
      followOpts(abort),
      fs.stream,
      fs.stat,
      fs.readRange,
    )) as [AsyncIterable<Uint8Array>, IOResult]
    const grower = (async () => {
      await sleep(60)
      fs.append('/d/f', 'l2\n')
    })()
    const text = await drainFor(stream, 200, abort)
    await grower
    expect(text).toBe(
      '==> /d/f <==\nl1\n\n==> /d/f <==\nl1\n\n==> /d/f <==\nl2\n\n==> /d/f <==\nl2\n',
    )
  })

  it('names a raw-byte file in its first header', async () => {
    // A name byte that is not UTF-8 is written as that byte, as GNU tail writes
    // the name it was given. Mirrors test_tail.py.
    const name = `/d/x${String.fromCharCode(0xdcff)}`
    const fs = new Growing(new Map())
    fs.set(name, 'l1\n')
    const abort = new AbortController()
    const [stream] = (await tailGeneric(
      [spec(name)],
      [],
      followOpts(abort, { verbose: true }),
      fs.stream,
      fs.stat,
      fs.readRange,
    )) as [AsyncIterable<Uint8Array>, IOResult]
    const chunks: Uint8Array[] = []
    const drain = (async () => {
      for await (const chunk of stream) chunks.push(chunk)
    })()
    await sleep(60)
    abort.abort()
    await drain
    expect(Buffer.concat(chunks).toString('latin1')).toBe('==> /d/x\xff <==\nl1\n')
  })

  it('-F waits for a directory to be replaced by a file', async () => {
    // Pinned on coreutils 9.7: `tail -F dir` reports the directory
    // without giving up, keeps the name, and announces `has become
    // accessible` once a file stands there.
    const fs = new Growing(new Map([['/d/dir', null]]))
    const abort = new AbortController()
    const [stream, io] = (await tailGeneric(
      [spec('/d/dir')],
      [],
      followOpts(abort, { F: true }),
      fs.stream,
      fs.stat,
      fs.readRange,
    )) as [AsyncIterable<Uint8Array>, IOResult]
    const grower = (async () => {
      await sleep(60)
      fs.set('/d/dir', 'born\n')
    })()
    const text = await drainFor(stream, 200, abort)
    await grower
    expect(text).toBe('born\n')
    expect(DEC.decode(io.stderr as Uint8Array)).toBe(
      "tail: error reading '/d/dir': Is a directory\n" +
        'tail: /d/dir: cannot follow end of this type of file\n' +
        "tail: '/d/dir' has become accessible\n",
    )
  })

  it.each([true, false])(
    '-F waits out a directory that replaces the file (sized %s)',
    async (sized) => {
      // Pinned on coreutils 9.7: a directory standing where the followed
      // file was is `has been replaced with an untailable file`; -F
      // keeps the name and reads the file that replaces it from the
      // start, as `has become accessible`. A size-unknown backend must
      // not read the directory whole to find that out.
      const fs = new Growing(new Map([['/d/f', ENC.encode('a\n')]]), sized)
      const abort = new AbortController()
      const [stream, io] = (await tailGeneric(
        [spec('/d/f')],
        [],
        followOpts(abort, { F: true }),
        fs.stream,
        fs.stat,
        fs.readRange,
      )) as [AsyncIterable<Uint8Array>, IOResult]
      const grower = (async () => {
        await sleep(60)
        fs.data.set('/d/f', null)
        await sleep(60)
        fs.set('/d/f', 'b\n')
      })()
      const text = await drainFor(stream, 250, abort)
      await grower
      expect(text).toBe('a\nb\n')
      expect(DEC.decode(io.stderr as Uint8Array)).toBe(
        "tail: '/d/f' has been replaced with an untailable file\ntail: '/d/f' has become accessible\n",
      )
    },
  )

  it('a descriptor follow prints nothing while a directory stands there', async () => {
    // GNU keeps reading the descriptor it opened, which gains nothing.
    const fs = new Growing(new Map([['/d/f', ENC.encode('a\n')]]))
    const abort = new AbortController()
    const [stream, io] = (await tailGeneric(
      [spec('/d/f')],
      [],
      followOpts(abort),
      fs.stream,
      fs.stat,
      fs.readRange,
    )) as [AsyncIterable<Uint8Array>, IOResult]
    const grower = (async () => {
      await sleep(60)
      fs.data.set('/d/f', null)
    })()
    const text = await drainFor(stream, 200, abort)
    await grower
    expect(text).toBe('a\n')
    expect(io.stderr).toBeNull()
    expect(io.exitCode).toBe(0)
  })

  const givingUp: [Record<string, string | boolean>, string][] = [
    [{ follow: true }, '; giving up on this name'],
    [{ follow: 'descriptor', retry: true }, ''],
  ]
  it.each(givingUp)('gives up on a directory without a name retry (%o)', async (flags, suffix) => {
    const fs = new Growing(new Map([['/d/dir', null]]))
    const [stream, io] = (await tailGeneric(
      [spec('/d/dir')],
      [],
      ctx({ sleep_interval: '0.02', ...flags }),
      fs.stream,
      fs.stat,
      fs.readRange,
    )) as [ByteSource | null, IOResult]
    expect(stream).toBeNull()
    expect(io.exitCode).toBe(1)
    expect(
      DEC.decode(io.stderr as Uint8Array).endsWith(
        `tail: error reading '/d/dir': Is a directory\ntail: /d/dir: cannot follow end of this type of file${suffix}\ntail: no files remaining\n`,
      ),
    ).toBe(true)
  })

  it('switches headers as files take turns', async () => {
    const fs = new Growing(new Map())
    fs.set('/d/p', 'p\n')
    fs.set('/d/q', 'q\n')
    const abort = new AbortController()
    const [stream] = (await tailGeneric(
      [spec('/d/p'), spec('/d/q')],
      [],
      followOpts(abort),
      fs.stream,
      fs.stat,
      fs.readRange,
    )) as [AsyncIterable<Uint8Array>, IOResult]
    const grower = (async () => {
      await sleep(60)
      fs.append('/d/p', 'p2\n')
      await sleep(60)
      fs.append('/d/q', 'q2\n')
      await sleep(60)
      fs.append('/d/q', 'q3\n')
    })()
    const text = await drainFor(stream, 350, abort)
    await grower
    expect(text).toBe(
      '==> /d/p <==\np\n\n==> /d/q <==\nq\n\n==> /d/p <==\np2\n\n==> /d/q <==\nq2\nq3\n',
    )
  })

  it('-F waits for a file to appear', async () => {
    const fs = new Growing(new Map())
    const abort = new AbortController()
    const [stream, io] = (await tailGeneric(
      [spec('/d/later')],
      [],
      ctx({ F: true, sleep_interval: '0.02' }, abort.signal),
      fs.stream,
      fs.stat,
      fs.readRange,
    )) as [AsyncIterable<Uint8Array>, IOResult]
    const grower = (async () => {
      await sleep(60)
      fs.set('/d/later', 'born\n')
    })()
    const text = await drainFor(stream, 250, abort)
    await grower
    expect(text).toBe('born\n')
    expect(DEC.decode(io.stderr as Uint8Array)).toContain(
      "tail: '/d/later' has appeared;  following new file\n",
    )
  })

  it('--retry under a descriptor covers the initial open only', async () => {
    const fs = new Growing(new Map())
    const abort = new AbortController()
    const [stream, io] = (await tailGeneric(
      [spec('/d/later')],
      [],
      ctx({ F: true, follow: 'descriptor', sleep_interval: '0.02' }, abort.signal),
      fs.stream,
      fs.stat,
      fs.readRange,
    )) as [AsyncIterable<Uint8Array>, IOResult]
    const first = DEC.decode(io.stderr as Uint8Array)
    expect(
      first.startsWith('tail: warning: --retry only effective for the initial open\ntail: '),
    ).toBe(true)
    expect(first.endsWith('No such file or directory\n')).toBe(true)
    const grower = (async () => {
      await sleep(60)
      fs.set('/d/later', 'born\n')
      await sleep(100)
      fs.data.delete('/d/later')
    })()
    const text = await drainFor(stream, 300, abort)
    await grower
    expect(text).toBe('born\n')
    expect(
      DEC.decode(io.stderr as Uint8Array).endsWith(
        "tail: '/d/later' has appeared;  following new file\n",
      ),
    ).toBe(true)
  })

  it.each([true, false])(
    '-F treats a read that finds nothing as inaccessible (sized %s)',
    async (sized) => {
      // A rotation can land between a poll's stat and its read; -F then
      // takes the same road as a failed stat, `has become inaccessible`,
      // and picks the name up again from the start when it is back.
      const fs = new Growing(new Map([['/d/f', ENC.encode('a\n')]]), sized)
      let trip = false
      const tripped = (): void => {
        if (!trip) return
        trip = false
        const err = new Error('ENOENT') as Error & { code: string }
        err.code = 'ENOENT'
        throw err
      }
      const stream = async function* (p: PathSpec): AsyncIterable<Uint8Array> {
        tripped()
        yield* fs.stream(p)
      }
      const readRange = async function* (
        p: PathSpec,
        offset: number,
        size: number | null,
      ): AsyncIterable<Uint8Array> {
        tripped()
        yield* fs.readRange(p, offset, size)
      }
      const abort = new AbortController()
      const [out, io] = (await tailGeneric(
        [spec('/d/f')],
        [],
        followOpts(abort, { F: true }),
        stream,
        fs.stat,
        readRange,
      )) as [AsyncIterable<Uint8Array>, IOResult]
      const grower = (async () => {
        await sleep(60)
        fs.set('/d/f', 'a\nb\n')
        trip = true
      })()
      const text = await drainFor(out, 300, abort)
      await grower
      expect(text).toBe('a\na\nb\n')
      expect(DEC.decode(io.stderr as Uint8Array)).toBe(
        "tail: '/d/f' has become inaccessible: No such file or directory\ntail: '/d/f' has appeared;  following new file\n",
      )
    },
  )

  it.each([{ F: true }, { f: true, retry: true }])(
    '--retry waits for an operand whose first read fails (%o)',
    async (flags) => {
      // The first read is the open (there is no handle to hold), so one
      // that fails after the operand's stat passed is a failed open:
      // reported as the stat's failure would have been, and waited for
      // under --retry, which covers the initial open under a descriptor
      // follow too.
      const fs = new Growing(new Map([['/d/f', ENC.encode('a\n')]]))
      let trip = true
      const tripped = (): void => {
        if (!trip) return
        trip = false
        const err = new Error('ENOENT') as Error & { code: string }
        err.code = 'ENOENT'
        throw err
      }
      const stream = async function* (p: PathSpec): AsyncIterable<Uint8Array> {
        tripped()
        yield* fs.stream(p)
      }
      const readRange = async function* (
        p: PathSpec,
        offset: number,
        size: number | null,
      ): AsyncIterable<Uint8Array> {
        tripped()
        yield* fs.readRange(p, offset, size)
      }
      const abort = new AbortController()
      const [out, io] = (await tailGeneric(
        [spec('/d/f')],
        [],
        followOpts(abort, flags),
        stream,
        fs.stat,
        readRange,
      )) as [AsyncIterable<Uint8Array>, IOResult]
      const text = await drainFor(out, 300, abort)
      expect(text).toBe('a\n')
      expect(io.exitCode).toBe(1)
      expect(DEC.decode(io.stderr as Uint8Array)).toBe(
        ('f' in flags ? 'tail: warning: --retry only effective for the initial open\n' : '') +
          "tail: cannot open '/d/f' for reading: No such file or directory\ntail: '/d/f' has appeared;  following new file\n",
      )
    },
  )

  it('-f without --retry gives up on an operand whose first read fails', async () => {
    const fs = new Growing(new Map([['/d/f', ENC.encode('a\n')]]))
    const stream = (): AsyncIterable<Uint8Array> => {
      const err = new Error('ENOENT') as Error & { code: string }
      err.code = 'ENOENT'
      return { [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(err) }) }
    }
    const abort = new AbortController()
    const [out, io] = (await tailGeneric(
      [spec('/d/f')],
      [],
      followOpts(abort, { f: true }),
      stream,
      fs.stat,
      stream,
    )) as [AsyncIterable<Uint8Array>, IOResult]
    const text = await drainFor(out, 300, abort)
    expect(text).toBe('')
    expect(io.exitCode).toBe(1)
    expect(DEC.decode(io.stderr as Uint8Array)).toBe(
      "tail: cannot open '/d/f' for reading: No such file or directory\ntail: no files remaining\n",
    )
  })

  it('--follow=name gives up on a read that finds nothing', async () => {
    const fs = new Growing(new Map([['/d/f', ENC.encode('a\n')]]))
    let trip = false
    const readRange = async function* (
      p: PathSpec,
      offset: number,
      size: number | null,
    ): AsyncIterable<Uint8Array> {
      if (!trip) {
        yield* fs.readRange(p, offset, size)
        return
      }
      trip = false
      const err = new Error('ENOENT') as Error & { code: string }
      err.code = 'ENOENT'
      throw err
    }
    const abort = new AbortController()
    const [stream, io] = (await tailGeneric(
      [spec('/d/f')],
      [],
      followOpts(abort, { follow: 'name' }),
      fs.stream,
      fs.stat,
      readRange,
    )) as [AsyncIterable<Uint8Array>, IOResult]
    const grower = (async () => {
      await sleep(60)
      fs.set('/d/f', 'a\nb\n')
      trip = true
    })()
    const text = await drainFor(stream, 300, abort)
    await grower
    expect(text).toBe('a\n')
    expect(DEC.decode(io.stderr as Uint8Array)).toBe(
      'tail: /d/f: No such file or directory\ntail: no files remaining\n',
    )
    expect(io.exitCode).toBe(1)
  })

  it('--follow=name reports a file that vanishes', async () => {
    const fs = new Growing(new Map())
    fs.set('/d/gone', 'x\n')
    const abort = new AbortController()
    const [stream, io] = (await tailGeneric(
      [spec('/d/gone')],
      [],
      followOpts(abort, { follow: 'name' }),
      fs.stream,
      fs.stat,
      fs.readRange,
    )) as [AsyncIterable<Uint8Array>, IOResult]
    const grower = (async () => {
      await sleep(60)
      fs.data.delete('/d/gone')
    })()
    const text = await drainFor(stream, 250, abort)
    await grower
    expect(text).toBe('x\n')
    expect(DEC.decode(io.stderr as Uint8Array)).toBe(
      'tail: /d/gone: No such file or directory\ntail: no files remaining\n',
    )
    expect(io.exitCode).toBe(1)
  })
})

// The flags tail follows by, or the stderr its refusal prints, which exits 1.
function said(flags: Record<string, FlagValue>): FollowFlags | string {
  const answer = parseFlags(flags)
  if (!(answer instanceof IOResult)) return answer.following
  expect(answer.exitCode).toBe(1)
  return DEC.decode(answer.stderr as Uint8Array)
}

// Both of tail's own flag refusals name the refused word through gnulib's
// quote(), so a byte outside 0x20-0x7e comes back escaped rather than
// interpolated raw. Every row measured against GNU coreutils 9.4 under
// `LC_ALL=C` with a raw `bytes` argv (`tail --follow=<w>`, `tail -s <w>`).
// Mirrors test_tail.py.
const QUOTED_WORDS: [string, string][] = [
  ['xé', 'x\\303\\251'],
  ['x\r', 'x\\r'],
]

describe('tail quotes the word it names', () => {
  it.each(QUOTED_WORDS)('escapes %j in the --follow clause', (value, escaped) => {
    expect(said({ follow: value })).toBe(
      `tail: invalid argument '${escaped}' for '--follow'\n` +
        "Valid arguments are:\n  - 'descriptor'\n  - 'name'\n" +
        "Try 'tail --help' for more information.\n",
    )
  })

  it.each(QUOTED_WORDS)('escapes %j in the -s clause', (value, escaped) => {
    expect(said({ sleep_interval: `1${value}` })).toBe(
      `tail: invalid number of seconds: '1${escaped}'\n`,
    )
  })
})

// `tail --follow=d` and `--follow=n` both exit 0 (measured, coreutils 9.4):
// the two candidates share no prefix, so one letter is enough. Mirrors
// test_tail.py.
// --pid is a decimal with an optional plus, after blanks, that fits a pid_t;
// --max-unchanged-stats the same count, unbounded, and only checked (pinned on
// debian:stable-slim). Mirrors test_tail.py.
describe('tail --pid and --max-unchanged-stats', () => {
  it('reads plain decimals', () => {
    const answer = said({ pid: ' +5' })
    expect(typeof answer === 'string' ? answer : answer.pid).toBe(5)
    expect(said({ pid: '-1' })).toBe("tail: invalid PID: '-1'\n")
    expect(said({ pid: '2147483648' })).toBe(
      "tail: invalid PID: '2147483648': Value too large for defined data type\n",
    )
    expect(said({ max_unchanged_stats: '3k' })).toBe(
      "tail: invalid maximum number of unchanged stats between opens: '3k'\n",
    )
  })

  it('ends a follow once its pid is gone', async () => {
    const ws = new Workspace({ '/r': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.shell("printf 'a\\n' > /r/f")
      const io = await ws.shell(
        '(sleep 0.2; echo b >> /r/f) & tail -f -s 0.05 --pid=$! /r/f; echo rc=$?',
      )
      expect(stdoutStr(io)).toBe('a\nb\nrc=0\n')
      const ignored = await ws.shell('tail --pid=1 /r/f')
      expect([stdoutStr(ignored), stderrStr(ignored)]).toEqual([
        'a\nb\n',
        'tail: warning: PID ignored; --pid=PID is useful only when following\n',
      ])
    } finally {
      await ws.close()
    }
  })
})

describe('tail --follow accepts an unambiguous prefix', () => {
  it.each([
    ['d', false],
    ['n', true],
  ])('resolves --follow=%s', (value, byName) => {
    const answer = said({ follow: value })
    expect(typeof answer === 'string' ? answer : answer.follow).toBe(true)
    expect(typeof answer === 'string' ? answer : answer.byName).toBe(byName)
  })

  it('still refuses an unmatched word', () => {
    const answer = said({ follow: 'nn' })
    expect(typeof answer === 'string' ? answer.split('\n')[0] : answer).toBe(
      "tail: invalid argument 'nn' for '--follow'",
    )
  })
})

// `-s` is `xstrtod` plus `0 <= s`, and the two halves answer separately.
// Every row measured on GNU coreutils 9.4 with a raw `bytes` argv
// (`tail -s <v> f`). Mirrors test_tail.py.
describe('tail -s reads exactly what strtod reads', () => {
  it.each(['\r1', '0x.8p1', 'infinity'])('accepts %j', (value) => {
    const answer = said({ sleep_interval: value })
    expect(typeof answer).not.toBe('string')
  })

  // TRAILING whitespace is not strtod's, and `0 <= nan` is false. Both
  // hosts accepted `tail -s $'1\r'` before this, because `Number()` and
  // python's `float()` strip trailing whitespace where `xstrtod` demands
  // the whole string be consumed.
  it.each(['1\r', '0xp1', 'nan'])('refuses %j', (value) => {
    const answer = said({ sleep_interval: value })
    expect(typeof answer).toBe('string')
  })
})

// mirage-rs reads -n and -c as magnitudes counted from one end, the last of
// the two typed wins, and -s past every double waits forever. Mirrors
// test_tail.py.
describe('tail parseFlags', () => {
  it.each([
    [
      { lines: '+3' },
      { lines: null, fromLine: 3, byteCount: null, fromByte: null, terminator: 10 },
    ],
    [
      { lines: '-3' },
      { lines: 3, fromLine: null, byteCount: null, fromByte: null, terminator: 10 },
    ],
    [
      { lines: '2', bytes: '1k' },
      { lines: null, fromLine: null, byteCount: 1024, fromByte: null, terminator: 10 },
    ],
    [
      { bytes: '+2', lines: '4' },
      { lines: 4, fromLine: null, byteCount: null, fromByte: null, terminator: 10 },
    ],
  ])('counts %j', (flags, counts) => {
    const parsed = parseFlags(flags)
    if (parsed instanceof IOResult) throw new Error('tail refused a count')
    expect(parsed.counts).toEqual(counts)
  })

  it.each([
    [{}, 1],
    [{ sleep_interval: '0.5' }, 0.5],
    [{ sleep_interval: 'inf' }, Number.POSITIVE_INFINITY],
  ])('waits %j as %s seconds', (flags, interval) => {
    const parsed = parseFlags(flags)
    if (parsed instanceof IOResult) throw new Error('tail refused -s')
    expect(parsed.following.interval).toBe(interval)
  })

  it('refuses a count in its own words', () => {
    expect(said({ lines: '2K' })).toBe("tail: invalid number of lines: '2K'\n")
    expect(said({ bytes: 'x' })).toBe("tail: invalid number of bytes: 'x'\n")
  })
})

// A RAM mount whose stat and reads carry a token that changes with the
// content, so `fresh` revalidates the way a stamping backend does.
class Stamped extends RAMVFS {
  override readonly readRevalidatable: boolean = true

  override async stat(path: PathSpec): Promise<FileStat> {
    const row = await super.stat(path)
    return new FileStat({
      name: row.name,
      size: row.size,
      type: row.type,
      fingerprint: String(row.size),
    })
  }

  override async read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> {
    const timer = startOp()
    const data = await materialize(await super.read(path, handed, offset, size))
    const whole = await materialize(await super.read(path, handed))
    record('read', path.virtual, 'ram', data.byteLength, timer, {
      fingerprint: String(whole.byteLength),
    })
    return data
  }
}

async function printed(job: JobHandle | null, want: string): Promise<string> {
  let shown = ''
  for (let i = 0; i < 40 && shown !== want; i++) {
    shown = DEC.decode(await job?.console.snapshot(Channel.STDOUT))
    if (shown !== want) await sleep(50)
  }
  return shown
}

describe('a follow prints each append past the file cache', () => {
  // A follow polls at the dispatcher for what the backend holds now: neither the
  // cached body nor the stat the freshness probe kept has the bytes it
  // waits for, under either read policy. Mirrors Python's
  // test_follow_prints_each_append_past_the_file_cache.
  it.each([
    [ReadPolicy.FRESH, 'cold'],
    [ReadPolicy.FRESH, 'warm'],
    [ReadPolicy.BOUNDED, 'cold'],
    [ReadPolicy.BOUNDED, 'warm'],
  ] as const)('%s, %s', async (policy, start) => {
    const ram = new Stamped()
    Object.assign(ram, { cachesReads: true })
    const ws = new Workspace(
      { '/m': ram },
      {
        mode: MountMode.WRITE,
        read: { policy, ttl: DEFAULT_READ_TTL },
      },
    )
    try {
      ram.store.files.set('/log', ENC.encode('l1\n'))
      if (start === 'warm') await ws.shell('cat /m/log')
      await ws.shell('tail -f -s 0.05 /m/log &')
      const job = ws.jobTable.get(1, ws.sessionManager.defaultId)
      expect(await printed(job, 'l1\n')).toBe('l1\n')
      for (const body of ['l1\nl2\n', 'l1\nl2\nl3\n']) {
        ram.store.files.set('/log', ENC.encode(body))
        expect(await printed(job, body)).toBe(body)
      }
      expect((await ws.shell('kill %1')).exitCode).toBe(0)
    } finally {
      await ws.close()
    }
  })
})

// Mirrors the last_lines and follow cases in test_tail.py.
describe('tail asks the mount for the last lines', () => {
  it.each([
    [{}, 10],
    [{ lines: '2' }, 2],
    [{ lines: '-2' }, 2],
    [{ lines: '+2' }, null],
    [{ bytes: '2' }, null],
  ] as const)('with %j asks for %s', async (flags, asked) => {
    const fs = new Growing(new Map())
    fs.set('/d/log', 'a\nb\nc\n')
    const calls: number[] = []
    const result = await tailGeneric(
      [spec('/d/log')],
      [],
      ctx(flags),
      fs.stream,
      fs.stat,
      null,
      (_p, n) => {
        calls.push(n)
        return Promise.resolve(ENC.encode('c\n'))
      },
    )
    const [out] = result as [ByteSource, IOResult]
    const data = DEC.decode(await materialize(out))
    expect(calls).toEqual(asked === null ? [] : [asked])
    if (asked !== null) expect(data).toBe('c\n')
  })

  // Mirrors test_tail_reports_a_failed_operand_and_prints_the_next.
  it.each([false, true])(
    'reports a failed operand and prints the next (stop at header: %s)',
    async (stop) => {
      const fs = new Growing(new Map())
      for (const name of ['/big', '/gone', '/small']) fs.set(name, '')
      const result = await tailGeneric(
        [spec('/big'), spec('/gone'), spec('/small')],
        [],
        ctx({ lines: '1' }),
        fs.stream,
        fs.stat,
        null,
        (p) =>
          p.virtual === '/big'
            ? Promise.reject(efbig(p))
            : p.virtual === '/gone'
              ? Promise.reject(enoent(p))
              : Promise.resolve(ENC.encode('ok\n')),
      )
      const [out, io] = result as [ByteSource, IOResult]
      if (stop) {
        const it = (out as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
        expect(DEC.decode((await it.next()).value as Uint8Array)).toBe('==> /big <==\n')
        await it.return?.()
        expect([io.exitCode, DEC.decode(io.stderr as Uint8Array)]).toEqual([
          1,
          "tail: error reading '/big': File too large\n",
        ])
        return
      }
      expect(DEC.decode(await materialize(out))).toBe('==> /big <==\n\n==> /small <==\nok\n')
      expect(io.exitCode).toBe(1)
      expect(DEC.decode(io.stderr as Uint8Array)).toBe(
        "tail: error reading '/big': File too large\n" +
          "tail: cannot open '/gone' for reading: No such file or directory\n",
      )
    },
  )

  it('streams what the mount hands over under -f, first print included', async () => {
    const fs = new Growing(new Map())
    fs.set('/d/log', 'a\nb\nc\n')
    const abort = new AbortController()
    const asked: [number, number][] = []
    const added = async function* (): AsyncIterable<Uint8Array> {
      yield ENC.encode('c\n')
      await sleep(40)
      yield ENC.encode('d\n')
      await new Promise((resolve) => setTimeout(resolve, 10_000))
    }
    const result = await tailGeneric(
      [spec('/d/log')],
      [],
      followOpts(abort, { lines: '1' }),
      fs.stream,
      fs.stat,
      fs.readRange,
      () => Promise.reject(new Error('a follow asked for the last lines')),
      (_p, n, interval) => {
        asked.push([n, interval])
        return Promise.resolve(added())
      },
    )
    const [stream] = result as [AsyncIterable<Uint8Array>, IOResult]
    expect(await drainFor(stream, 120, abort)).toBe('c\nd\n')
    expect(asked).toEqual([[1, 0.02]])
  })

  it('closes the follow when the reader stops at its header', async () => {
    const fs = new Growing(new Map())
    fs.set('/d/log', 'a\nb\nc\n')
    const abort = new AbortController()
    const closed: boolean[] = []
    const added: AsyncIterableIterator<Uint8Array> = {
      next: () => Promise.reject(new Error('the follow was read')),
      return: () => {
        closed.push(true)
        return Promise.resolve({ value: undefined, done: true })
      },
      [Symbol.asyncIterator]() {
        return this
      },
    }
    const result = await tailGeneric(
      [spec('/d/log')],
      [],
      followOpts(abort, { lines: '1', verbose: true }),
      fs.stream,
      fs.stat,
      fs.readRange,
      () => Promise.resolve(ENC.encode('c\n')),
      () => Promise.resolve(added),
    )
    const [stream] = result as [AsyncIterable<Uint8Array>, IOResult]
    const lines = stream[Symbol.asyncIterator]()
    expect(DEC.decode((await lines.next()).value as Uint8Array)).toBe('==> /d/log <==\n')
    await lines.return?.()
    expect(closed).toEqual([true])
  })

  it('reads the first print whole when the follow polls', async () => {
    const fs = new Growing(new Map())
    fs.set('/d/log', 'a\nb\n')
    const abort = new AbortController()
    const result = await tailGeneric(
      [spec('/d/log')],
      [],
      followOpts(abort, { lines: '1' }),
      fs.stream,
      fs.stat,
      fs.readRange,
      () => Promise.reject(new Error('a polled follow asked for the last lines')),
      () => Promise.resolve(null),
    )
    const [stream] = result as [AsyncIterable<Uint8Array>, IOResult]
    const grower = (async () => {
      await sleep(50)
      fs.append('/d/log', 'c\n')
    })()
    const text = await drainFor(stream, 150, abort)
    await grower
    expect(text).toBe('b\nc\n')
  })
})

it.each([
  [{ lines: '+2' }, 0],
  [{ bytes: '+3' }, 0],
  [{ bytes: '4' }, 1],
] as const)('checks size only to seek: %j', async (flags, checks) => {
  const fs = new Growing(new Map([['/d/log', ENC.encode('x\nlast')]]))
  const sizes: string[] = []
  const result = await tailGeneric(
    [spec('/d/log')],
    [],
    ctx({ ...flags }),
    fs.stream,
    fs.stat,
    fs.readRange,
    undefined,
    undefined,
    (p) => {
      sizes.push(p.virtual)
      return Promise.resolve(6)
    },
  )
  if (result === null) throw new Error('missing command result')
  const [source, io] = result
  expect(sizes).toEqual([])
  expect(DEC.decode(await materialize(source))).toBe('last')
  expect(io.exitCode).toBe(0)
  expect(sizes).toEqual(checks ? ['/d/log'] : [])
  expect(fs.windows).toEqual(checks ? [4] : [])
})

it.each([
  [true, 4, [4], 0],
  [false, 4, [], 1],
  [true, 0, [1], 0],
  [true, (1 << 20) + 1, [1 << 16, 1 << 16, 1 << 18, (1 << 19) + (1 << 17) + 1], 0],
] as const)(
  'seeks past a large prefix (sized %s, %i remaining)',
  async (sized, remaining, windows, wholeReads) => {
    const skip = 1 << 20
    const data = ENC.encode('x'.repeat(skip) + 'y'.repeat(remaining))
    const fs = new Growing(new Map([['/d/log', data]]), sized)
    const result = await tailGeneric(
      [spec('/d/log')],
      [],
      ctx({ bytes: `+${String(skip + 1)}` }),
      fs.stream,
      fs.stat,
      fs.readRange,
    )
    if (result === null) throw new Error('missing command result')
    const [source, io] = result
    expect(DEC.decode(await materialize(source))).toBe('y'.repeat(remaining))
    expect(io.exitCode).toBe(0)
    expect(fs.windows).toEqual(windows)
    expect(fs.wholeReads).toBe(wholeReads)
  },
)

it.each([
  [3 * CHUNK_SIZE + 3, 1 << 20, 0],
  [3 * CHUNK_SIZE + 3, 2 * CHUNK_SIZE, 3 * CHUNK_SIZE],
  [1 << 20, 2 << 20, 0],
  [(1 << 20) + 1, 2 << 20, (1 << 20) - CHUNK_SIZE],
])('reuses only the windows that fit: %i bytes, %i free', async (size, room, reread) => {
  const line = 'a' + 'b'.repeat(size - CHUNK_SIZE - 3) + 'c'.repeat(CHUNK_SIZE)
  const fs = new Growing(new Map([['/d/log', ENC.encode('x\n' + line)]]))
  const result = await tailGeneric(
    [spec('/d/log')],
    [],
    ctx({ lines: '1' }),
    fs.stream,
    fs.stat,
    fs.readRange,
  )
  if (result === null) throw new Error('missing command result')
  const [source, io] = result
  let printed = ''
  await runWithMemory(new MemoryBudget(room, () => 0), async () => {
    for await (const chunk of source as AsyncIterable<Uint8Array>) printed += DEC.decode(chunk)
  })
  expect(printed).toBe(line)
  expect(io.exitCode).toBe(0)
  expect(fs.ranged).toBe(size + reread)
  expect(fs.wholeReads).toBe(0)
})

it('drops the suffix when a short window forces a restart', async () => {
  const fs = new Growing(new Map([['/d/log', ENC.encode('x\n' + 'a'.repeat(CHUNK_SIZE + 1))]]))
  async function* short(p: PathSpec, offset: number, size: number | null) {
    await Promise.resolve()
    if (offset === 0) {
      fs.set(p.virtual, 'x\nnew')
      yield ENC.encode('x')
    } else {
      yield ENC.encode('a'.repeat(size ?? 0))
    }
  }
  const result = await tailGeneric(
    [spec('/d/log')],
    [],
    ctx({ lines: '1' }),
    fs.stream,
    fs.stat,
    short,
  )
  if (result === null) throw new Error('missing command result')
  const [source, io] = result
  expect(DEC.decode(await materialize(source))).toBe('new')
  expect(io.exitCode).toBe(0)
  expect(fs.wholeReads).toBe(1)
})

it.each([
  [{ lines: '2' }, 16, 16384],
  [{ bytes: '1000' }, 1000, 1000],
  [{ lines: String(2 << 20) }, 16 << 20, 17 << 20],
] as const)('reads seekable tails through bounded ranges: %j', async (flags, expected, maximum) => {
  const size = 40 << 20
  let requested = 0
  const block = ENC.encode('1234567\n'.repeat(2049))
  const stat = (): Promise<FileStat> =>
    Promise.resolve(new FileStat({ name: 'log', type: FileType.FILE, size }))
  const read = (): AsyncIterable<Uint8Array> => {
    throw new Error('must use range reads')
  }
  async function* range(
    _path: PathSpec,
    offset: number,
    count: number | null,
  ): AsyncGenerator<Uint8Array> {
    if (count === null) throw new Error('an open-ended range')
    expect(count).toBeLessThanOrEqual(1 << 20)
    requested += count
    await Promise.resolve()
    for (let at = offset; at < offset + count; at += 16384) {
      yield block.subarray(at % 8, (at % 8) + Math.min(16384, offset + count - at))
    }
  }
  await runWithMemory(new MemoryBudget(32 << 20, () => 0), async () => {
    const result = await tailGeneric([spec('/d/log')], [], ctx({ ...flags }), read, stat, range)
    if (result === null) throw new Error('missing command result')
    const [source, io] = result
    let seen = 0
    for await (const part of source as AsyncIterable<Uint8Array>) {
      expect(part.length).toBeLessThanOrEqual(16384)
      seen += part.length
    }
    expect(seen).toBe(expected)
    expect(io.exitCode).toBe(0)
  })
  expect(requested).toBeLessThanOrEqual(maximum + expected)
})

it.each([{ lines: '1' }, { bytes: '4' }])(
  'reads streamed bytes when stat reports zero: %j',
  async (flags) => {
    const read = async function* (): AsyncGenerator<Uint8Array> {
      await Promise.resolve()
      yield ENC.encode('first\nlast')
    }
    const result = await tailGeneric(
      [spec('/pipe')],
      [],
      ctx(flags),
      read,
      () =>
        Promise.resolve(new FileStat({ name: 'pipe', type: FileType.FILE, size: 0, mode: 0o600 })),
      () => {
        throw new Error('a zero-size stat does not establish a seekable file')
      },
    )
    if (result === null) throw new Error('missing command result')
    expect(await materialize(result[0])).toEqual(ENC.encode('last'))
    expect(result[1].exitCode).toBe(0)
  },
)

// Outputs from GNU coreutils 9.7 (debian:stable-slim), each line in a
// fresh directory. Mirrors test_tail.py.
it.each([
  ['seq 20 > f; tail f', '11\n12\n13\n14\n15\n16\n17\n18\n19\n20\n', '', 0],
  ['seq 20 > f; tail -n 3 f', '18\n19\n20\n', '', 0],
  ['seq 20 > f; tail -n +18 f', '18\n19\n20\n', '', 0],
  ['seq 20 > f; tail -c 6 f', '19\n20\n', '', 0],
  ['seq 20 > f; tail -c +48 f', '\n20\n', '', 0],
  ['seq 20 > f; seq 3 > g; tail -n 2 f g', '==> f <==\n19\n20\n\n==> g <==\n2\n3\n', '', 0],
  ['seq 20 > f; seq 3 > g; tail -q -n 1 f g', '20\n3\n', '', 0],
  ['seq 20 > f; tail -v -n 1 f', '==> f <==\n20\n', '', 0],
  ['seq 5 > f; tail -n 0 f; echo rc=$?', 'rc=0\n', '', 0],
  [
    'tail nope; echo rc=$?',
    'rc=1\n',
    "tail: cannot open 'nope' for reading: No such file or directory\n",
    0,
  ],
  ['seq 20 > f; tail -n x f; echo rc=$?', 'rc=1\n', "tail: invalid number of lines: 'x'\n", 0],
  ['seq 20 > f; tail -3 f', '18\n19\n20\n', '', 0],
  ["printf 'a\\0b\\0c\\0' > f; tail -z -n 1 f | od -c | head -1", '0000000   c  \\0\n', '', 0],
  ['seq 20 > f; tail -n 3 < f', '18\n19\n20\n', '', 0],
  ['seq 5 > f; tail -c 0 f; echo rc=$?', 'rc=0\n', '', 0],
  ['seq 5 > f; tail -n -2 f', '4\n5\n', '', 0],
  ['seq 5 > f; tail --lines=2 f', '4\n5\n', '', 0],
  ['mkdir d; tail d; echo rc=$?', 'rc=1\n', "tail: error reading 'd': Is a directory\n", 0],
  ['seq 5 > f; tail -c 2K f | wc -c', '10\n', '', 0],
  ["printf 'abc' > f; tail -c 2 f; echo", 'bc\n', '', 0],
  [
    'seq 3 > f; tail -n 1 f nope; echo rc=$?',
    '==> f <==\n3\nrc=1\n',
    "tail: cannot open 'nope' for reading: No such file or directory\n",
    0,
  ],
  ['seq 3 > f; tail --bytes=+2 f', '\n2\n3\n', '', 0],
  ['seq 3 > f; tail -f --pid=999999 f; echo rc=$?', '1\n2\n3\nrc=0\n', '', 0],
  ['seq 3 > f; tail -F --pid=999999 -n 1 f; echo rc=$?', '3\nrc=0\n', '', 0],
  [
    'tail -f nope; echo rc=$?',
    'rc=1\n',
    "tail: cannot open 'nope' for reading: No such file or directory\ntail: no files remaining\n",
    0,
  ],
  [
    'mkdir d; tail -f d; echo rc=$?',
    'rc=1\n',
    "tail: error reading 'd': Is a directory\ntail: d: cannot follow end of this type of file; giving up on this name\ntail: no files remaining\n",
    0,
  ],
  ['seq 3 | tail -f -n 1; echo rc=$?', '3\nrc=0\n', '', 0],
  [
    'seq 3 > f; tail --retry -n 1 f; echo rc=$?',
    '3\nrc=0\n',
    'tail: warning: --retry ignored; --retry is useful only when following\n',
    0,
  ],
  [
    'seq 3 > f; tail --pid=1 -n 1 f; echo rc=$?',
    '3\nrc=0\n',
    'tail: warning: PID ignored; --pid=PID is useful only when following\n',
    0,
  ],
  ['seq 3 > f; tail -s 0.1 -n 1 f; echo rc=$?', '3\nrc=0\n', '', 0],
  ['seq 3 > f; tail -s x -f f; echo rc=$?', 'rc=1\n', "tail: invalid number of seconds: 'x'\n", 0],
  [
    'seq 3 > f; tail --max-unchanged-stats=x -f f; echo rc=$?',
    'rc=1\n',
    "tail: invalid maximum number of unchanged stats between opens: 'x'\n",
    0,
  ],
  ['seq 3 > f; tail --pid=x -f f; echo rc=$?', 'rc=1\n', "tail: invalid PID: 'x'\n", 0],
  ['seq 3 > f; tail -n 1 -c 2 f', '3\n', '', 0],
  ['seq 3 > f; tail -c 2 -n 1 f', '3\n', '', 0],
  ['seq 3 > f; tail -c +x f; echo rc=$?', 'rc=1\n', "tail: invalid number of bytes: '+x'\n", 0],
  ['seq 3 > f; tail -n 99999999999999999999 f', '1\n2\n3\n', '', 0],
  ['seq 3 > f; tail -c 99999999999999999999 f | wc -c', '6\n', '', 0],
  ['seq 3 > f; tail -n +0 f', '1\n2\n3\n', '', 0],
  ['seq 3 > f; tail -c +0 f', '1\n2\n3\n', '', 0],
  ['seq 3 > f; tail -n 1 f f', '==> f <==\n3\n\n==> f <==\n3\n', '', 0],
  ['seq 3 > f; tail -n 1 - < f', '3\n', '', 0],
  ['seq 3 > f; tail -n 1 -- - f < f', '==> standard input <==\n3\n\n==> f <==\n3\n', '', 0],
  ['seq 3 > f; tail -1 f', '3\n', '', 0],
  [
    'seq 3 > f; tail -n 2 --zero-terminated f | od -c | head -1',
    '0000000   1  \\n   2  \\n   3  \\n\n',
    '',
    0,
  ],
  ['seq 10 > f; tail -n 2 --quiet f', '9\n10\n', '', 0],
  ['seq 10 > f; tail -n 2 --silent f f', '9\n10\n9\n10\n', '', 0],
  ['seq 10 > f; tail -n 2 --verbose f', '==> f <==\n9\n10\n', '', 0],
  ['seq 10 > f; tail --follow=name --pid=999999 -n 1 f; echo rc=$?', '10\nrc=0\n', '', 0],
  ['seq 10 > f; tail --follow=descriptor --pid=999999 -n 1 f; echo rc=$?', '10\nrc=0\n', '', 0],
  [
    'seq 10 > f; tail --follow=bogus f; echo rc=$?',
    'rc=1\n',
    "tail: invalid argument 'bogus' for '--follow'\nValid arguments are:\n  - 'descriptor'\n  - 'name'\nTry 'tail --help' for more information.\n",
    0,
  ],
  [
    'seq 10 > f; tail -n 1 nope f; echo rc=$?',
    '==> f <==\n10\nrc=1\n',
    "tail: cannot open 'nope' for reading: No such file or directory\n",
    0,
  ],
  ["printf 'a\\nb' > f; tail -n 1 f; echo", 'b\n', '', 0],
  ["printf 'a\\nb\\n' > f; tail -c 1 f | od -c | head -1", '0000000  \\n\n', '', 0],
  ["printf '' > f; tail -n 3 f; echo rc=$?", 'rc=0\n', '', 0],
  ['seq 100000 > f; tail -n 2 f', '99999\n100000\n', '', 0],
  ['seq 100000 > f; tail -c 7 f', '100000\n', '', 0],
  ['seq 100000 > f; tail -n +99999 f', '99999\n100000\n', '', 0],
  ['seq 100000 | tail -n 2', '99999\n100000\n', '', 0],
  ['seq 100000 | tail -c 7', '100000\n', '', 0],
  ['seq 100000 | tail -n +99999', '99999\n100000\n', '', 0],
  [
    'stat; echo rc=$?',
    'rc=1\n',
    "stat: missing operand\nTry 'stat --help' for more information.\n",
    0,
  ],
  [
    'mkdir d; tail -f < d; echo rc=$?',
    'rc=1\n',
    "tail: error reading 'standard input': Is a directory\ntail: 'standard input': cannot follow end of this type of file; giving up on this name\ntail: no files remaining\n",
    0,
  ],
  [
    'mkdir d; tail -c1 -f < d; echo rc=$?',
    'rc=1\n',
    "tail: error reading 'standard input': Is a directory\n",
    0,
  ],
  [
    "mkdir d; printf 'x\\n' > f; tail -c1 f d nosuch; echo rc=$?",
    '==> f <==\n\n\n==> d <==\nrc=1\n',
    "tail: error reading 'd': Is a directory\n",
    0,
  ],
  [
    "mkdir d; printf 'x\\n' > f; tail -c1 - f < d; echo rc=$?",
    '==> standard input <==\nrc=1\n',
    "tail: error reading 'standard input': Is a directory\n",
    0,
  ],
  [
    "mkdir d; printf 'x\\n' > f; tail -n +2 - f < d; echo rc=$?",
    '==> standard input <==\n\n==> f <==\nrc=1\n',
    "tail: error reading 'standard input': Is a directory\n",
    0,
  ],
  [
    'mkdir d; tail -f - nosuch < d; echo rc=$?',
    '==> standard input <==\nrc=1\n',
    "tail: error reading 'standard input': Is a directory\ntail: 'standard input': cannot follow end of this type of file; giving up on this name\ntail: cannot open 'nosuch' for reading: No such file or directory\ntail: no files remaining\n",
    0,
  ],
  [
    'mkdir d; tail -f --retry < d; echo rc=$?',
    'rc=1\n',
    "tail: warning: --retry only effective for the initial open\ntail: error reading 'standard input': Is a directory\ntail: 'standard input': cannot follow end of this type of file\ntail: no files remaining\n",
    0,
  ],
  [
    "mkdir 'a b'; tail -f 'a b'; echo rc=$?",
    'rc=1\n',
    "tail: error reading 'a b': Is a directory\ntail: 'a b': cannot follow end of this type of file; giving up on this name\ntail: no files remaining\n",
    0,
  ],
  [
    "mkdir d; printf 'x\\n' > f; timeout 0.5 tail -f f - < d; echo rc=$?",
    '==> f <==\nx\n\n==> standard input <==\nrc=124\n',
    "tail: error reading 'standard input': Is a directory\ntail: 'standard input': cannot follow end of this type of file; giving up on this name\n",
    0,
  ],
  [
    "mkdir d; printf 'x\\n' > f; tail -c1 -f d nosuch f; echo rc=$?",
    '==> d <==\nrc=1\n',
    "tail: error reading 'd': Is a directory\n",
    0,
  ],
  [
    'mkdir d; tail -c0 -f < d; echo rc=$?',
    'rc=1\n',
    "tail: error reading 'standard input': Is a directory\n",
    0,
  ],
  [
    'mkdir d; tail -f nosuch - < d; echo rc=$?',
    '==> standard input <==\nrc=1\n',
    "tail: cannot open 'nosuch' for reading: No such file or directory\ntail: error reading 'standard input': Is a directory\ntail: 'standard input': cannot follow end of this type of file; giving up on this name\ntail: no files remaining\n",
    0,
  ],
  [
    "mkdir d e; printf 'x\\n' > f; timeout 0.5 tail -f d e f; echo rc=$?",
    '==> d <==\n\n==> e <==\n\n==> f <==\nx\nrc=124\n',
    "tail: error reading 'd': Is a directory\ntail: d: cannot follow end of this type of file; giving up on this name\ntail: error reading 'e': Is a directory\ntail: e: cannot follow end of this type of file; giving up on this name\n",
    0,
  ],
  ["printf '1\\n2\\n3\\n' | tail +2; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; tail +2 f; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; tail +2l f; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  ["printf 'abcdef' > f; tail +3c f; echo; echo rc=$?", 'cdef\nrc=0\n', '', 0],
  [
    "printf '%s\\n' 1 2 3 4 5 6 7 8 9 10 11 12 > f; tail + f; echo rc=$?",
    '10\n11\n12\nrc=0\n',
    '',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; printf 'a\\nb\\n' > g; tail +2 f g; echo rc=$?",
    '==> f <==\n1\n2\n3\n\n==> g <==\na\nb\nrc=1\n',
    "tail: cannot open '+2' for reading: No such file or directory\n",
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -n 1 +2 f; echo rc=$?",
    '==> f <==\n3\nrc=1\n',
    "tail: cannot open '+2' for reading: No such file or directory\n",
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail +2 -q f; echo rc=$?",
    '1\n2\n3\nrc=1\n',
    "tail: cannot open '+2' for reading: No such file or directory\n",
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -q +2 f; echo rc=$?",
    '1\n2\n3\nrc=1\n',
    "tail: cannot open '+2' for reading: No such file or directory\n",
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; printf 'x\\n' > +2; tail +2 f; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  ["printf 'x\\ny\\n' > +2; tail +2; echo rc=$?", 'rc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; tail +2b f; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail +2x f; echo rc=$?",
    '==> f <==\n1\n2\n3\nrc=1\n',
    "tail: cannot open '+2x' for reading: No such file or directory\n",
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; tail +0 f; echo rc=$?", '1\n2\n3\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; tail +1 f; echo rc=$?", '1\n2\n3\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; tail +9 f; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail -- +2 f; echo rc=$?",
    '==> f <==\n1\n2\n3\nrc=1\n',
    "tail: cannot open '+2' for reading: No such file or directory\n",
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; tail +2 -- f; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' | tail +2 -; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail +99999999999999999999 f; echo rc=$?",
    'rc=1\n',
    "tail: invalid number: '+99999999999999999999': Numerical result out of range\n",
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail +2 f f; echo rc=$?",
    '==> f <==\n1\n2\n3\n\n==> f <==\n1\n2\n3\nrc=1\n',
    "tail: cannot open '+2' for reading: No such file or directory\n",
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; tail -2 f; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2 f f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; tail +2c f; echo rc=$?", '\n2\n3\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail +2 -n 1 f; echo rc=$?",
    '==> f <==\n3\nrc=1\n',
    "tail: cannot open '+2' for reading: No such file or directory\n",
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail +2 -c 1 f; echo rc=$?",
    '==> f <==\n\nrc=1\n',
    "tail: cannot open '+2' for reading: No such file or directory\n",
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail + 2 f; echo rc=$?",
    '==> f <==\n1\n2\n3\nrc=1\n',
    "tail: cannot open '+' for reading: No such file or directory\ntail: cannot open '2' for reading: No such file or directory\n",
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail +-2 f; echo rc=$?",
    '==> f <==\n1\n2\n3\nrc=1\n',
    "tail: cannot open '+-2' for reading: No such file or directory\n",
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; tail -2l f; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  ["printf 'abcdef' > f; tail -3c f; echo; echo rc=$?", 'def\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; tail -2b f; echo rc=$?", '1\n2\n3\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2x f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2 -q f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -q -2 f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2 -n 1 f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -n 1 -2 f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; tail -2 -- f; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail -- -2 f; echo rc=$?",
    '==> f <==\n1\n2\n3\nrc=1\n',
    "tail: cannot open '-2' for reading: No such file or directory\n",
    0,
  ],
  ["printf '1\\n2\\n3\\n' | tail -2 -; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' | tail -2; echo rc=$?", '2\n3\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2q f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -q2 f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2 f -q; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2 -q -v f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -1 -2 f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 1\n',
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; tail -12 f; echo rc=$?", '1\n2\n3\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail -99999999999999999999 f; echo rc=$?",
    'rc=1\n',
    "tail: invalid number: '-99999999999999999999': Numerical result out of range\n",
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -c f; echo rc=$?",
    'rc=1\n',
    "tail: invalid number of bytes: 'f'\n",
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; tail -l f; echo rc=$?", '1\n2\n3\nrc=0\n', '', 0],
  ["printf '1\\n2\\n3\\n' > f; tail -b f; echo rc=$?", '1\n2\n3\nrc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2 f g; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -v -2 f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2 --verbose f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail --verbose -2 f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2c -q f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2c f f; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  ["printf '1\\n2\\n3\\n' > f; tail -0 f; echo rc=$?", 'rc=0\n', '', 0],
  [
    "printf '1\\n2\\n3\\n' > f; tail -2 f --; echo rc=$?",
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  ['seq 1 2000 > f; tail +c f | wc -c; echo rc=$?', '8884\nrc=0\n', '', 0],
  ['seq 1 2000 > f; tail +l f | wc -l; echo rc=$?', '1991\nrc=0\n', '', 0],
  ['seq 1 2000 > f; tail +b f | wc -c; echo rc=$?', '3774\nrc=0\n', '', 0],
  ['seq 1 2000 > f; tail -2 -- | wc -l; echo rc=$?', '0\nrc=0\n', '', 0],
  [
    'seq 1 2000 > f; tail -x2 f; echo rc=$?',
    'rc=1\n',
    "tail: invalid option -- 'x'\nTry 'tail --help' for more information.\n",
    0,
  ],
  [
    'seq 1 2000 > f; tail -x -2 f; echo rc=$?',
    'rc=1\n',
    "tail: invalid option -- 'x'\nTry 'tail --help' for more information.\n",
    0,
  ],
  [
    'seq 1 2000 > f; tail -2 -x f; echo rc=$?',
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    'seq 1 2000 > f; tail --bogus -2 f; echo rc=$?',
    'rc=1\n',
    "tail: unrecognized option '--bogus'\nTry 'tail --help' for more information.\n",
    0,
  ],
  [
    'seq 1 2000 > f; tail -2 --bogus f; echo rc=$?',
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    'seq 1 2000 > f; tail -2 --bogus; echo rc=$?',
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    'seq 1 2000 > f; tail +2 --bogus; echo rc=$?',
    'rc=1\n',
    "tail: unrecognized option '--bogus'\nTry 'tail --help' for more information.\n",
    0,
  ],
  ['seq 1 2000 > f; tail -2c f | wc -c; echo rc=$?', '2\nrc=0\n', '', 0],
  ['seq 1 2000 > f; tail +1996l f; echo rc=$?', '1996\n1997\n1998\n1999\n2000\nrc=0\n', '', 0],
  [
    'seq 1 2000 > f; tail -2B f; echo rc=$?',
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    'seq 1 2000 > f; tail -2k f; echo rc=$?',
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    'seq 1 2000 > f; tail -2fl f; echo rc=$?',
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    'seq 1 2000 > f; tail -2ff f; echo rc=$?',
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  [
    'seq 1 2000 > f; tail -2cl f; echo rc=$?',
    'rc=1\n',
    'tail: option used in invalid context -- 2\n',
    0,
  ],
  ['seq 1 2000 > f; tail -02 f; echo rc=$?', '1999\n2000\nrc=0\n', '', 0],
  ['seq 1 2000 > f; tail +02 f | wc -l; echo rc=$?', '1999\nrc=0\n', '', 0],
  ['seq 1 2000 > f; tail -18446744073709551615 f | wc -l; echo rc=$?', '2000\nrc=0\n', '', 0],
  [
    'seq 1 2000 > f; tail -18446744073709551616 f | wc -l; echo rc=$?',
    '0\nrc=0\n',
    "tail: invalid number: '-18446744073709551616': Numerical result out of range\n",
    0,
  ],
  [
    'seq 1 2000 > f; tail -36028797018963968b f | wc -l; echo rc=$?',
    '0\nrc=0\n',
    "tail: invalid number: '-36028797018963968b'\n",
    0,
  ],
  ['seq 1 2000 > f; tail -n 99999999999999999999 f | wc -l; echo rc=$?', '2000\nrc=0\n', '', 0],
  ['seq 1 2000 > f; tail - f | wc -l; echo rc=$?', '13\nrc=0\n', '', 0],
  ['seq 1 2000 | tail - | wc -l; echo rc=$?', '10\nrc=0\n', '', 0],
  // GNU's option loop checks each value as it takes it and stops at the
  // first word getopt refuses, so a bad value typed before that word is
  // the one refused; typed after it, or valid, the word is.
  [
    'tail --follow= --nope',
    '',
    "tail: ambiguous argument '' for '--follow'\nValid arguments are:\n  - 'descriptor'\n  - 'name'\nTry 'tail --help' for more information.\n",
    1,
  ],
  [
    'tail --follow=bogus --follow=name',
    '',
    "tail: invalid argument 'bogus' for '--follow'\nValid arguments are:\n  - 'descriptor'\n  - 'name'\nTry 'tail --help' for more information.\n",
    1,
  ],
  [
    'tail --follow=bogus --follow=name --nope',
    '',
    "tail: invalid argument 'bogus' for '--follow'\nValid arguments are:\n  - 'descriptor'\n  - 'name'\nTry 'tail --help' for more information.\n",
    1,
  ],
  [
    'tail --follow=bogus --nope',
    '',
    "tail: invalid argument 'bogus' for '--follow'\nValid arguments are:\n  - 'descriptor'\n  - 'name'\nTry 'tail --help' for more information.\n",
    1,
  ],
  [
    'tail --follow=bogus -n',
    '',
    "tail: invalid argument 'bogus' for '--follow'\nValid arguments are:\n  - 'descriptor'\n  - 'name'\nTry 'tail --help' for more information.\n",
    1,
  ],
  [
    'tail --follow=bogus -n x',
    '',
    "tail: invalid argument 'bogus' for '--follow'\nValid arguments are:\n  - 'descriptor'\n  - 'name'\nTry 'tail --help' for more information.\n",
    1,
  ],
  [
    'tail --follow=name --nope',
    '',
    "tail: unrecognized option '--nope'\nTry 'tail --help' for more information.\n",
    1,
  ],
  [
    'tail --max-unchanged-stats=x --nope',
    '',
    "tail: invalid maximum number of unchanged stats between opens: 'x'\n",
    1,
  ],
  [
    'tail --nope --follow=bogus',
    '',
    "tail: unrecognized option '--nope'\nTry 'tail --help' for more information.\n",
    1,
  ],
  ['tail --pid=x --nope', '', "tail: invalid PID: 'x'\n", 1],
  ['tail -c x --nope', '', "tail: invalid number of bytes: 'x'\n", 1],
  ['tail -c y -n x', '', "tail: invalid number of bytes: 'y'\n", 1],
  [
    'tail -f --follow=bogus --nope',
    '',
    "tail: invalid argument 'bogus' for '--follow'\nValid arguments are:\n  - 'descriptor'\n  - 'name'\nTry 'tail --help' for more information.\n",
    1,
  ],
  ['tail -f -n x --nope', '', "tail: invalid number of lines: 'x'\n", 1],
  ['tail -n 1 -n x', '', "tail: invalid number of lines: 'x'\n", 1],
  ['tail -n x --follow=bogus', '', "tail: invalid number of lines: 'x'\n", 1],
  ['tail -n x --nope', '', "tail: invalid number of lines: 'x'\n", 1],
  ['tail -n x -c y', '', "tail: invalid number of lines: 'x'\n", 1],
  ['tail -s x --nope', '', "tail: invalid number of seconds: 'x'\n", 1],
  ['tail -s x --pid=y', '', "tail: invalid number of seconds: 'x'\n", 1],
  ["printf 'a\\n' | tail --follow=name -f", 'a\n', '', 0],
  ["printf 'a\\n' | tail -f --follow=name", '', "tail: cannot follow '-' by name\n", 1],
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

// A caller's flags may hold a count as an integer, which tail's scan reads as
// the digits a line would have typed. Mirrors test_tail.py.
it('reads an integer count as its digits', () => {
  const parsed = parseFlags({ lines: 2 })
  if (parsed instanceof IOResult) throw new Error('tail refused its flags')
  expect(parsed.counts.lines).toBe(2)
})

// Twin of test_tail_on_a_redirected_file_reads_its_end_and_leaves_it_read.
it('reads a redirected file from its end and leaves it read', async () => {
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('seq 30000 > /data/f; seq 10 > /data/t')
    const result = await ws.shell(
      "{ tail -n 2; echo cat:; cat; } < /data/f; { head -n 1 > /dev/null; tail -n 3; } < /data/t; { head -c 2 > /dev/null; tail -c 4; echo '|'; cat; } < /data/t; tail -n 1 /data/t - < /data/f",
    )
    expect(new TextDecoder().decode(result.stdout)).toBe(
      '29999\n30000\ncat:\n8\n9\n10\n\n10\n|\n==> /data/t <==\n10\n\n==> standard input <==\n30000\n',
    )
  } finally {
    await ws.close()
  }
})

/** A RAM mount whose `f` stats as a file but refuses its reads, as a host file
 * the process may not read does. */
class Unreadable extends RAMVFS {
  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
    signal?: AbortSignal,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    if (path.virtual.endsWith('/f')) return Promise.reject(eacces(path))
    return super.read(path, handed, offset, size, signal)
  }
}

// Twin of test_a_start_past_the_end_still_opens_the_file.
it('opens the file before a start past its end', async () => {
  const vfs = new Unreadable()
  await vfs.write(PathSpec.fromStrPath('/f'), new TextEncoder().encode('abc\n'))
  const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
  try {
    const result = await ws.shell(
      'tail -c +100 /data/f; echo rc=$?; tail -c +2000000 /data/f; echo rc=$?; ' +
        'tail -c +2 /data/f; echo rc=$?; tail -c 0 /data/f; echo rc=$?',
    )
    expect(stdoutStr(result)).toBe('rc=1\nrc=1\nrc=1\nrc=0\n')
    expect(stderrStr(result)).toBe(
      "tail: cannot open '/data/f' for reading: Permission denied\n".repeat(3),
    )
  } finally {
    await ws.close()
  }
})

// Twin of test_each_window_of_a_redirect_reads_where_its_file_is_now: tail
// reads a redirect's windows where the descriptor's file is as each is asked,
// at its new name once the line renames it; once the line removes it, a window
// fails where it would have started, the file then the descriptor's alone.
it("reads each window of a redirect where the descriptor's file is now", async () => {
  const asked: string[] = []
  const names: (string | null)[] = ['/data/f', '/data/g', null]
  const read = async function* (p: PathSpec, _offset: number, size: number | null) {
    asked.push(p.virtual)
    yield await Promise.resolve(new Uint8Array(size ?? 0).fill(0x78))
  }
  const window = held(read, { named: () => names.shift() ?? null })
  const got: string[] = []
  for (const offset of [0, 2]) {
    got.push(DEC.decode(await materialize(window(PathSpec.fromStrPath('/data/f'), offset, 2))))
  }
  const gone = await materialize(window(PathSpec.fromStrPath('/data/f'), 4, 2)).catch(
    (err: unknown) => err,
  )
  expect(got).toEqual(['xx', 'xx'])
  expect(gone).toBeInstanceOf(NameLost)
  expect((gone as NameLost).offset).toBe(4)
  expect(asked).toEqual(['/data/f', '/data/g'])
})

// Twin of test_tail_reads_on_through_a_redirect_whose_file_loses_its_name: a
// redirect's file the line removes, or renames another over, while tail reads
// it in windows: the rest comes from the descriptor, which still reads the
// file, so tail prints all it promised, as GNU's does.
it.each(['rm /data/big', 'mv /data/other /data/big'])(
  'reads on through a redirect whose file loses its name (%s)',
  async (lose) => {
    const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      const result = await ws.shell(
        'seq 1 600000 > /data/big; echo other > /data/other; ' +
          `tail -c +1 < /data/big | { read -N 1 x; ${lose}; cat; } ` +
          '| cksum; seq 1 600000 | tail -c +2 | cksum',
      )
      const [first, second] = stdoutStr(result).split('\n')
      expect(first).toBe(second)
    } finally {
      await ws.close()
    }
  },
)
