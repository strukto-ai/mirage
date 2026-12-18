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
import { type ByteSource, IOResult, materialize } from '../../../../io/types.ts'
import { DEFAULT_READ_TTL, FileStat, MountMode, PathSpec, ReadPolicy } from '../../../../types.ts'
import type { Handed } from '../../../../vfs/types.ts'
import { record, startOp } from '../../../../observe/context.ts'
import { Channel } from '../../../../shell/console/index.ts'
import type { JobHandle } from '../../../../execution/job/handle.ts'
import { RAMVFS } from '../../../../vfs/ram/ram.ts'
import { Workspace } from '../../../../workspace/workspace/workspace.ts'
import { stderrStr, stdoutStr } from '../../../../../tests/workspace/fixtures/workspace_fixture.ts'
import { bytesOf, Growing } from '../../../../../tests/fixtures/growing.ts'
import { CHUNK_SIZE } from '../../../../io/cooperative.ts'
import type { CommandFnResult, Context } from '../../../config.ts'
import { efbig } from '../../../../errors/fs.ts'
import { mountKey } from '../../../../utils/key_prefix.ts'
import { parseFlags, tailGeneric as generic } from './tail.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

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
    // the name it was given. Mirrors test_follow.py.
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
