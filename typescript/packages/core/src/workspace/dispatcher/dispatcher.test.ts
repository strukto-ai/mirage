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

import { mountView } from '../../commands/builtin/utils/links.ts'
import { describe, expect, it, vi } from 'vitest'
import { OpReport, type ByteSource } from '../../io/types.ts'
import { recordStream } from '../../observe/context.ts'
import { Mount } from '../mount/spec.ts'
import { dispatchedReadTree, treeWalk } from '../planner/walk.ts'
import { dispatched } from '../../test-utils.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { SERVED_BY } from '../../mount/changes.ts'
import { ManualClock } from '../../utils/clock.ts'
import { apiRequest } from '../../core/api/client.ts'
import { MemoryExhausted } from '../../io/errors.ts'
import { ResponseTooLargeError } from '../../core/api/errors.ts'
import { bodyLimit, memoryRoom } from '../../io/memory.ts'
import type { Handed } from '../../vfs/types.ts'
import { eacces } from '../../errors/fs.ts'
import type { Policy } from '../../policy/base.ts'
import { SESSION_SCOPED, type SessionScopedMixin } from '../../policy/mixin.ts'
import type { DispatchFn } from '../../runtime/types.ts'
import type { Action, VfsContext, VfsResultContext } from '../../policy/types.ts'
import type { FileStat } from '../../types.ts'
import {
  FileChangeKind,
  Limit,
  MountMode,
  OnExceed,
  PathSpec,
  ReadPolicy,
  VFSName,
  WritePolicy,
} from '../../types.ts'
import type { OpRecord } from '../../observe/record.ts'
import { Workspace } from '../workspace/workspace.ts'
import { withCaller } from '../files.ts'
import { Tape, TAPE, StalledWriteRAM } from '../../../tests/workspace/fixtures/dispatched.ts'

const ENC = new TextEncoder()

const DEC = new TextDecoder()

it('leaves a symlink when a Files call is canceled during policy admission', async () => {
  const abort = new AbortController()
  const ws = new Workspace(
    { '/ram': [new RAMVFS(), MountMode.WRITE] },
    {
      policies: [
        {
          preVfs(ctx) {
            if (ctx.call.name === 'unlink') abort.abort()
            return null
          },
        },
      ],
    },
  )
  try {
    await ws.vfs.symlink('/ram/link', '/ram/target')
    const files = withCaller(ws.vfs, { fileSignal: abort.signal })
    await expect(files.unlink('/ram/link')).rejects.toMatchObject({ name: 'AbortError' })
    await expect(ws.vfs.readlink('/ram/link')).resolves.toBe('/ram/target')
  } finally {
    await ws.close()
  }
})

describe('dispatch applies limits on the executing mount', () => {
  it('a mount read entry cuts nothing, through a link either', async () => {
    const data = new RAMVFS()
    const plain = new RAMVFS()
    const ws = new Workspace(
      {
        '/data': [data, MountMode.EXEC, { read: new Limit({ maxBytes: 8 }) }],
        '/r': plain,
      },
      { mode: MountMode.EXEC },
    )
    try {
      await ws.shell('echo 0123456789abcdef > /data/big.txt')
      await ws.shell('ln -s /data/big.txt /r/link')
      const direct = (await ws.dispatch('read', '/data/big.txt')) as Uint8Array
      const viaLink = (await ws.dispatch('read', '/r/link')) as Uint8Array
      expect(DEC.decode(direct)).toBe('0123456789abcdef\n')
      expect(DEC.decode(viaLink)).toBe(DEC.decode(direct))
    } finally {
      await ws.close()
    }
  }, 30_000)

  it.each([
    [false, OnExceed.TRUNCATE],
    [true, OnExceed.TRUNCATE],
    [false, OnExceed.ERROR],
    [true, OnExceed.ERROR],
  ])('a mount read entry never cuts a file call (warm %s, %s)', async (warm, onExceed) => {
    const data = ENC.encode(
      Array.from({ length: 200 }, (_, i) => `line ${String(i + 1)}\n`).join(''),
    )
    const ram = new RAMVFS()
    Object.assign(ram, { cachesReads: warm })
    const ws = new Workspace(
      {
        '/data': [
          ram,
          MountMode.WRITE,
          { read: new Limit({ maxLines: 3, maxBytes: 5, onExceed }) },
        ],
      },
      { mode: MountMode.WRITE },
    )
    try {
      await ws.vfs.write('/data/f.txt', data)
      if (warm) await ws.cache.set('/data/f.txt', data, { ttl: 600 })
      expect(DEC.decode(await ws.vfs.read('/data/f.txt'))).toBe(DEC.decode(data))
      const window = await ws.vfs.read('/data/f.txt', { offset: 100, size: 200 })
      expect(DEC.decode(window)).toBe(DEC.decode(data.subarray(100, 300)))
      const tail = await ws.vfs.read('/data/f.txt', { offset: 100 })
      expect(DEC.decode(tail)).toBe(DEC.decode(data.subarray(100)))
      const streamed = await pullAll(await ws.vfs.read('/data/f.txt', { stream: true }))
      expect(streamed.join('')).toBe(DEC.decode(data))
    } finally {
      await ws.close()
    }
  })
})

describe('dispatch resolves a rendered filetype by path extension', () => {
  it('the renderer of a filetype wins over the plain read', async () => {
    // gdocs/gsheets/gslides render their reads under a compound filetype.
    // Every dispatch-based path (crossmount relay, FUSE) reaches the
    // renderer by the path's extension, as the shell does.
    class DocRAM extends RAMVFS {
      override readonly renderers: Readonly<Record<string, string>> = {
        '.gdoc.json': 'readDoc',
      }

      readDoc(): Promise<Uint8Array> {
        return Promise.resolve(ENC.encode('rendered'))
      }
    }
    const ram = new DocRAM()
    const ws = new Workspace({ '/m': ram }, { mode: MountMode.EXEC })
    try {
      await ws.shell('echo raw > /m/doc.gdoc.json')
      const bytes = (await ws.dispatch('read', '/m/doc.gdoc.json')) as Uint8Array
      expect(DEC.decode(bytes)).toBe('rendered')
    } finally {
      await ws.close()
    }
  }, 30_000)
})

it('names the path the op ran on in its report', async () => {
  // A record names the file a link led to, read off the report rather than
  // from a second follow of the link.
  const ws = new Workspace({ '/ram': new RAMVFS() }, { mode: MountMode.WRITE })
  try {
    await ws.shell('echo body > /ram/a.txt; ln -s a.txt /ram/lk')
    const report = new OpReport()
    const { dispatcher } = ws as unknown as { dispatcher: { dispatch: DispatchFn } }
    await dispatcher.dispatch('read', PathSpec.fromStrPath('/ram/lk'), [], {}, report)
    expect(report.path).toBe('/ram/a.txt')
  } finally {
    await ws.close()
  }
})

class ReadsResults implements Policy {
  postVfs(_ctx: VfsResultContext): Action | null {
    return null
  }
}

const WHOLE = '0123456789'.repeat(5)

async function pullAll(stream: unknown): Promise<string[]> {
  const chunks: string[] = []
  for await (const chunk of stream as AsyncIterable<Uint8Array>) chunks.push(DEC.decode(chunk))
  return chunks
}

describe('concurrent cold reads of one file', () => {
  class RecordedTape extends Tape {
    override async read(path: PathSpec): Promise<ByteSource> {
      return this.recorded((await super.read(path)) as AsyncIterable<Uint8Array>, path)
    }

    private async *recorded(
      stream: AsyncIterable<Uint8Array>,
      path: PathSpec,
    ): AsyncIterable<Uint8Array> {
      const rec = recordStream('read', path.virtual, 'tape', { fingerprint: 'v1' })
      for await (const chunk of stream) {
        if (rec !== null) rec.bytes += chunk.byteLength
        yield chunk
      }
      if (rec !== null) rec.complete = true
    }
  }
  const staged = (tape: Tape): Workspace =>
    new Workspace(
      { '/tape': new Mount(tape, { mode: MountMode.WRITE, write: WritePolicy.STAGED }) },
      { cache: {}, mode: MountMode.WRITE },
    )
  const observed = (ws: Workspace): OpRecord[] => {
    const manager = ws.namespace.mountFor(TAPE).cacheManager
    if (manager === null) throw new Error('no cache manager')
    const seen: OpRecord[] = []
    const observe = manager.observe.bind(manager)
    manager.observe = (rec, owner) => {
      if (rec.complete) seen.push(rec)
      observe(rec, owner)
    }
    return seen
  }
  const dispatcherOf = (ws: Workspace): DispatchFn =>
    (ws as unknown as { dispatcher: { dispatch: DispatchFn } }).dispatcher.dispatch.bind(
      (ws as unknown as { dispatcher: object }).dispatcher,
    )

  it.each([ReadPolicy.BOUNDED, ReadPolicy.FRESH])(
    'tell the cache a %s mount read policy',
    async (policy) => {
      const tape = new RecordedTape()
      Object.assign(tape, { readRevalidatable: true })
      const ws = new Workspace(
        { '/tape': tape },
        { cache: {}, mode: MountMode.WRITE, read: { policy, ttl: 600 } },
      )
      try {
        const manager = ws.namespace.mountFor(TAPE).cacheManager
        if (manager === null) throw new Error('no cache manager')
        const told: boolean[] = []
        const fill = manager.fill.bind(manager)
        const fillStream = manager.fillStream.bind(manager)
        manager.fill = ((...args: Parameters<typeof fill>) => {
          told.push(args[3]?.fresh === true)
          return fill(...args)
        }) as typeof manager.fill
        manager.fillStream = ((...args: Parameters<typeof fillStream>) => {
          told.push(args[3]?.fresh === true)
          return fillStream(...args)
        }) as typeof manager.fillStream
        await ws.dispatch('read', TAPE)
        await manager.invalidate(PathSpec.fromStrPath(TAPE), FileChangeKind.UPDATE)
        await pullAll(await ws.dispatch('read', TAPE, [], { stream: true }))
        expect(told).toEqual([policy === ReadPolicy.FRESH, policy === ReadPolicy.FRESH])
      } finally {
        await ws.close()
      }
    },
  )

  it('share one backend read when streamed', async () => {
    const tape = new RecordedTape()
    const ws = staged(tape)
    try {
      const seen = observed(ws)
      const dispatch = dispatcherOf(ws)
      const reports = [new OpReport(), new OpReport()]
      const [first] = await dispatch(
        'read',
        PathSpec.fromStrPath(TAPE),
        [],
        { stream: true },
        reports[0],
      )
      const [second] = await dispatch(
        'read',
        PathSpec.fromStrPath(TAPE),
        [],
        { stream: true },
        reports[1],
      )
      const got = await Promise.all([pullAll(first), pullAll(second)])
      expect(got.map((chunks) => chunks.join(''))).toEqual([WHOLE, WHOLE])
      expect([tape.reads, tape.pulled]).toEqual([1, 5])
      expect(reports.map((report) => report.source)).toEqual([null, VFSName.RAM])
      expect(seen.length).toBeGreaterThanOrEqual(2)
      expect(new Set(seen.map((rec) => rec.fingerprint))).toEqual(new Set(['v1']))
    } finally {
      await ws.close()
    }
  })

  it('share one backend read when read whole', async () => {
    let open = (): void => undefined
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    class HeldTape extends RecordedTape {
      override async read(path: PathSpec): Promise<ByteSource> {
        const stream = await super.read(path)
        await gate
        return stream
      }
    }
    const tape = new HeldTape()
    const ws = staged(tape)
    try {
      const seen = observed(ws)
      const manager = ws.namespace.mountFor(TAPE).cacheManager
      if (manager === null) throw new Error('no cache manager')
      const fill = manager.fill.bind(manager)
      let entered = 0
      let both = (): void => undefined
      const bothEntered = new Promise<void>((resolve) => {
        both = resolve
      })
      manager.fill = ((...args: Parameters<typeof fill>) => {
        entered += 1
        if (entered === 2) both()
        return fill(...args)
      }) as typeof manager.fill
      const dispatch = dispatcherOf(ws)
      const reports = [new OpReport(), new OpReport()]
      const reads = reports.map((report) =>
        dispatch('read', PathSpec.fromStrPath(TAPE), [], {}, report),
      )
      await bothEntered
      open()
      const got = await Promise.all(reads)
      expect(got.map(([data]) => DEC.decode(data as Uint8Array))).toEqual([WHOLE, WHOLE])
      expect(tape.reads).toBe(1)
      expect(reports.map((report) => String(report.source)).sort()).toEqual(['null', VFSName.RAM])
      expect(seen.length).toBeGreaterThanOrEqual(2)
      expect(new Set(seen.map((rec) => rec.fingerprint))).toEqual(new Set(['v1']))
    } finally {
      await ws.close()
    }
  })

  const gated = (): { gate: Promise<void>; open: () => void } => {
    let open = (): void => undefined
    const gate = new Promise<void>((resolve) => {
      open = resolve
    })
    return { gate, open }
  }
  const counted = <F extends (...args: never[]) => unknown>(
    fn: F,
    want: number,
  ): { spy: F; entered: Promise<void> } => {
    let seen = 0
    let all = (): void => undefined
    const entered = new Promise<void>((resolve) => {
      all = resolve
    })
    const spy = ((...args: Parameters<F>) => {
      seen += 1
      if (seen === want) all()
      return fn(...args)
    }) as F
    return { spy, entered }
  }

  it('count the window a joined ranged read asked for', async () => {
    const { gate, open } = gated()
    class HeldTape extends RecordedTape {
      override async read(path: PathSpec): Promise<ByteSource> {
        const stream = await super.read(path)
        await gate
        return stream
      }
    }
    const tape = new HeldTape()
    const ws = staged(tape)
    try {
      const seen = observed(ws)
      const manager = ws.namespace.mountFor(TAPE).cacheManager
      if (manager === null) throw new Error('no cache manager')
      const { spy, entered } = counted(manager.fill.bind(manager), 2)
      manager.fill = spy
      const dispatch = dispatcherOf(ws)
      const reports = [new OpReport(), new OpReport()]
      const reads = [
        dispatch('read', PathSpec.fromStrPath(TAPE), [], {}, reports[0]),
        dispatch('read', PathSpec.fromStrPath(TAPE), [], { offset: 1, size: 3 }, reports[1]),
      ]
      await entered
      open()
      const got = await Promise.all(reads)
      expect(got.map(([data]) => DEC.decode(data as Uint8Array))).toEqual([WHOLE, '123'])
      expect(tape.reads).toBe(1)
      expect([reports[1]?.source, reports[1]?.bytes]).toEqual([VFSName.RAM, 3])
      expect(seen.filter((rec) => rec.source === VFSName.RAM).map((rec) => rec.bytes)).toEqual([3])
    } finally {
      await ws.close()
    }
  })

  it('report nothing for a joined stream that fails before its first chunk', async () => {
    const { gate, open } = gated()
    async function* snapped(): AsyncIterable<Uint8Array> {
      await Promise.resolve()
      yield* []
      throw new Error('tape snapped')
    }
    class FailingTape extends Tape {
      override async read(): Promise<ByteSource> {
        this.reads += 1
        await gate
        return snapped()
      }
    }
    const tape = new FailingTape()
    const ws = staged(tape)
    try {
      const manager = ws.namespace.mountFor(TAPE).cacheManager
      if (manager === null) throw new Error('no cache manager')
      const { spy, entered } = counted(manager.fillStream.bind(manager), 2)
      manager.fillStream = spy
      const dispatch = dispatcherOf(ws)
      const reports = [new OpReport(), new OpReport()]
      const reads = reports.map((report) =>
        dispatch('read', PathSpec.fromStrPath(TAPE), [], { stream: true }, report),
      )
      await entered
      open()
      const got = await Promise.allSettled(reads)
      expect(got.map((outcome) => outcome.status)).toEqual(['rejected', 'rejected'])
      expect(tape.reads).toBe(1)
      expect(reports.map((report) => report.completed)).toEqual([false, false])
    } finally {
      await ws.close()
    }
  })
})

describe('a streamed read', () => {
  it('stops at the window before a cold cache drains the file', async () => {
    const tape = new Tape()
    const ws = new Workspace({ '/tape': tape }, { cache: {} })
    try {
      const stream = await ws.vfs.read(TAPE, { offset: 8, size: 4, stream: true })
      expect(await pullAll(stream)).toEqual(['8901'])
      expect([tape.reads, tape.pulled, tape.closed]).toEqual([1, 2, true])
      expect(DEC.decode(await ws.vfs.read(TAPE))).toBe(WHOLE)
      const warm = await ws.vfs.read(TAPE, { offset: 13, size: 4, stream: true })
      expect(await pullAll(warm)).toEqual(['3456'])
      expect([tape.reads, tape.pulled]).toEqual([2, 7])
    } finally {
      await ws.close()
    }
  })

  it('only sees errors in the requested prefix of a bounded stream', async () => {
    const tape = new Tape()
    tape.failAt = 10
    const ws = new Workspace({ '/tape': tape }, { cache: {} })
    try {
      const stream = await ws.vfs.read(TAPE, { offset: 8, size: 2, stream: true })
      expect(await pullAll(stream)).toEqual(['89'])
      await expect(ws.vfs.read(TAPE, { offset: 8, size: 3, stream: true })).rejects.toThrow(
        'tape snapped',
      )
      expect(tape.reads).toBe(2)
    } finally {
      await ws.close()
    }
  })

  it('arrives as it is pulled and fills the cache', async () => {
    const tape = new Tape()
    const ws = new Workspace({ '/tape': tape }, { cache: {}, mode: MountMode.WRITE })
    try {
      const stream = await ws.dispatch('read', TAPE, [], { stream: true })
      expect(tape.pulled).toBe(1)
      expect(await pullAll(stream)).toEqual(Array<string>(5).fill('0123456789'))
      expect(DEC.decode((await ws.dispatch('read', TAPE)) as Uint8Array)).toBe(WHOLE)
      expect(tape.reads).toBe(1)
    } finally {
      await ws.close()
    }
  })

  it('fails at the call', async () => {
    const ws = new Workspace({ '/tape': new Tape() }, { mode: MountMode.WRITE })
    try {
      await expect(
        ws.dispatch('read', '/tape/missing.txt', [], { stream: true }),
      ).rejects.toMatchObject({ code: 'ENOENT' })
    } finally {
      await ws.close()
    }
  })

  it.each([
    [[], { offset: 5 }],
    [[], { size: 4 }],
    [[new ReadsResults()], {}],
  ])('with policies %o and window %o is answered whole', async (policies, window) => {
    const tape = new Tape()
    const ws = new Workspace({ '/tape': tape }, { mode: MountMode.WRITE, policies })
    try {
      const got = await ws.dispatch('read', TAPE, [], { ...window, stream: true })
      expect(got).toBeInstanceOf(Uint8Array)
      expect(tape.reads).toBe(1)
    } finally {
      await ws.close()
    }
  })

  it.each([OnExceed.TRUNCATE, OnExceed.ERROR])(
    'is never cut by a mount read entry (%s)',
    async (onExceed) => {
      const tape = new Tape()
      const ws = new Workspace(
        { '/tape': [tape, MountMode.WRITE, { read: new Limit({ maxBytes: 15, onExceed }) }] },
        { mode: MountMode.WRITE },
      )
      try {
        const stream = await ws.dispatch('read', TAPE, [], { stream: true, filetype: null })
        expect((await pullAll(stream)).join('')).toBe('0123456789'.repeat(5))
        expect(tape.pulled).toBe(5)
      } finally {
        await ws.close()
      }
    },
  )

  it('closes and keeps nothing when closed before its first pull', async () => {
    const tape = new Tape()
    const ws = new Workspace({ '/tape': tape }, { mode: MountMode.WRITE })
    try {
      const stream = (await ws.dispatch('read', TAPE, [], {
        stream: true,
      })) as AsyncGenerator<Uint8Array>
      await stream.return(undefined)
      expect([tape.pulled, tape.closed]).toEqual([1, true])
      await ws.dispatch('read', TAPE)
      expect(tape.reads).toBe(2)
    } finally {
      await ws.close()
    }
  })

  it('keeps none of itself when a write lands during it', async () => {
    const tape = new Tape()
    const ws = new Workspace({ '/tape': tape }, { cache: {}, mode: MountMode.WRITE })
    try {
      const stream = await ws.dispatch('read', TAPE, [], { stream: true })
      await ws.dispatch('write', TAPE, [ENC.encode('new')])
      expect((await pullAll(stream))[0]).toBe('0123456789')
      expect(DEC.decode((await ws.dispatch('read', TAPE)) as Uint8Array)).toBe('new')
      expect(tape.reads).toBe(1)
    } finally {
      await ws.close()
    }
  })

  it('keeps nothing past the drain budget', async () => {
    const tape = new Tape()
    const ws = new Workspace({ '/tape': tape }, { cache: {}, mode: MountMode.WRITE })
    try {
      ws.cache.maxDrainBytes = 20
      const stream = await ws.dispatch('read', TAPE, [], { stream: true })
      expect((await pullAll(stream)).join('')).toBe(WHOLE)
      await ws.dispatch('read', TAPE)
      expect(tape.reads).toBe(2)
    } finally {
      await ws.close()
    }
  })
})

describe('a command reads at the dispatcher', () => {
  it.each([
    'cat /d/a.txt',
    'head -n 1 /d/a.txt',
    'tail -n 1 /d/a.txt',
    'wc -l /d/a.txt',
    'grep a /d/a.txt',
    'rg a /d/a.txt',
    'sort /d/a.txt',
    'md5sum /d/a.txt',
  ])('%s', async (line) => {
    const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/d/a.txt', 'a\nb\n')
      const seen = dispatched(ws)
      const out = await ws.shell(line)
      expect(out.exitCode).toBe(0)
      expect(seen).toContainEqual(['read', '/d/a.txt'])
    } finally {
      await ws.close()
    }
  })
})

// A RAM store that answers a read of a path in `voiced` in another store's
// voice: an error of its own, or no bytes.
class DirVoiceRAM extends RAMVFS {
  constructor(
    readonly voice: ((virtual: string) => Error) | Uint8Array,
    readonly voiced: ReadonlySet<string>,
  ) {
    super()
  }

  answer(path: PathSpec): Uint8Array {
    if (this.voice instanceof Uint8Array) return this.voice
    throw this.voice(path.virtual)
  }

  override async read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
    signal?: AbortSignal,
  ): Promise<ByteSource> {
    if (this.voiced.has(path.mountPath)) return this.answer(path)
    return super.read(path, handed, offset, size, signal)
  }
}

// A store whose backend fails for a path in `voiced`, on a stat as on a read.
class UpstreamFailingRAM extends DirVoiceRAM {
  override stat(path: PathSpec): Promise<FileStat> {
    if (this.voiced.has(path.mountPath)) return Promise.reject(upstream(path.virtual))
    return super.stat(path)
  }
}

const upstream = (virtual: string): Error =>
  Object.assign(new Error(`upstream 502 Bad Gateway: ${virtual}`), { code: 'EIO' })

const hostNamed = (virtual: string): Error =>
  Object.assign(new Error('Is a directory'), { code: 'EISDIR', path: `/host${virtual}` })

async function drained(stream: AsyncIterable<Uint8Array>): Promise<string> {
  let text = ''
  for await (const chunk of stream) text += DEC.decode(chunk)
  return text
}

/** The code a read is refused with, null when it answers. */
function refusalCode(read: Promise<unknown>): Promise<string | null | undefined> {
  return read.then(
    () => null,
    (err: unknown) => (err as { code?: string }).code,
  )
}

const WS_READS: [string, (ws: Workspace, path: string) => Promise<string>][] = [
  ['whole', async (ws, path) => DEC.decode(await ws.vfs.read(path))],
  ['ranged', async (ws, path) => DEC.decode(await ws.vfs.read(path, { offset: 0, size: 4 }))],
  ['streamed', async (ws, path) => drained(await ws.vfs.read(path, { stream: true }))],
]

describe('a read of a hidden link', () => {
  it('keeps a hidden link to a directory missing', async () => {
    // The probe walks no further than the caller sees: a hidden link to a
    // visible directory answers as a missing name, never as the directory
    // its target is.
    const vfs = new RAMVFS()
    vfs.store.dirs.add('/')
    vfs.store.dirs.add('/sub')
    vfs.store.files.set('/sub/x', ENC.encode('x'))
    const ws = new Workspace({ '/m': vfs }, { mode: MountMode.WRITE })
    try {
      await ws.shell('ln -s /m/sub /m/alias')
      ws.createSession('agent', { profile: { paths: { hide: ['/m/alias'] } } })
      const agent = ws.vfs.forSession('agent')
      expect(await refusalCode(agent.read('/m/alias'))).toBe('ENOENT')
      expect(await refusalCode(agent.read('/m/alias', { stream: true }).then(drained))).toBe(
        'ENOENT',
      )
      const io = await ws.shell('cat /m/alias', { sessionId: 'agent' })
      expect(DEC.decode(io.stderr)).toBe('cat: /m/alias: No such file or directory\n')
      expect(await refusalCode(ws.vfs.read('/m/alias'))).toBe('EISDIR')
    } finally {
      await ws.close()
    }
  })
})

describe.each(WS_READS)('a %s read through ws.vfs', (_, read) => {
  // A store answers a read of a directory in its own voice (a keyed store's
  // ENOENT, a driver's opaque error, no bytes); ws.vfs gets GNU's EISDIR at the
  // path it named, as a command does, and any other failure as it was.
  it.each([
    ['a keyed directory read', null, ['/sub'], { '/sub/x': 'x' }, '/m/sub', 'EISDIR'],
    ['an opaque directory read', () => new Error('Failure'), ['/d'], {}, '/m/d', 'EISDIR'],
    ['a host-named directory', hostNamed, ['/d'], {}, '/m/d', 'EISDIR'],
    ['a directory read empty', new Uint8Array(), ['/d'], {}, '/m/d', 'EISDIR'],
    ['an unrelated failure', (v: string) => eacces(v), [], { '/f': 'x' }, '/m/f', 'EACCES'],
  ] as [string, DirVoiceRAM['voice'] | null, string[], Record<string, string>, string, string][])(
    'answers %s with its own code at the path',
    async (_, voice, dirs, files, path, code) => {
      const vfs = voice === null ? new RAMVFS() : new DirVoiceRAM(voice, new Set([...dirs, '/f']))
      vfs.store.dirs.add('/')
      for (const dir of dirs) vfs.store.dirs.add(dir)
      for (const [name, text] of Object.entries(files)) vfs.store.files.set(name, ENC.encode(text))
      const ws = new Workspace({ '/m': vfs })
      try {
        const refused = await read(ws, path).then(
          () => null,
          (err: unknown) => err as { code?: string; message?: string },
        )
        expect(refused?.code).toBe(code)
        expect(refused?.message).toContain(path)
        expect(refused?.message).not.toContain('/host')
      } finally {
        await ws.close()
      }
    },
  )

  it("gives a read through a link its target's kind", async () => {
    // GNU's cat calls a link to a directory a directory, at the name it was
    // given; a link that leads nowhere stays absent, though its parent lists
    // its name.
    const vfs = new RAMVFS()
    vfs.store.dirs.add('/')
    vfs.store.dirs.add('/sub')
    vfs.store.files.set('/sub/x', ENC.encode('x'))
    const ws = new Workspace({ '/m': vfs }, { mode: MountMode.WRITE })
    try {
      await ws.shell('ln -s /m/sub /m/alias; ln -s /m/nope /m/gone')
      const refused = (p: string) =>
        read(ws, p).then(
          () => null,
          (err: unknown) => err as { code?: string; message?: string },
        )
      const alias = await refused('/m/alias')
      expect(alias?.code).toBe('EISDIR')
      expect(alias?.message).toContain('/m/alias')
      expect((await refused('/m/gone'))?.code).toBe('ENOENT')
    } finally {
      await ws.close()
    }
  })

  it('keeps the error of a file whose backend fails', async () => {
    // The directory probe's stat fails too, which proves nothing; the
    // parent's listing names the file, so reading past that stat called it
    // a directory.
    const vfs = new UpstreamFailingRAM(upstream, new Set(['/f']))
    vfs.store.dirs.add('/')
    vfs.store.files.set('/f', ENC.encode('x'))
    const ws = new Workspace({ '/m': vfs })
    try {
      const refused = await read(ws, '/m/f').then(
        () => null,
        (err: unknown) => err as { code?: string },
      )
      expect(refused?.code).toBe('EIO')
    } finally {
      await ws.close()
    }
  })

  it('reads a file, empty or not', async () => {
    const vfs = new RAMVFS()
    vfs.store.dirs.add('/')
    vfs.store.files.set('/f', ENC.encode('data'))
    vfs.store.files.set('/empty', new Uint8Array())
    const ws = new Workspace({ '/m': vfs })
    try {
      expect(await read(ws, '/m/f')).toBe('data')
      expect(await read(ws, '/m/empty')).toBe('')
    } finally {
      await ws.close()
    }
  })
})

describe('a write to a slash-terminated name', () => {
  it.each([
    ['/m/missing/', 'EISDIR'],
    ['/m/d/f/', 'EISDIR'],
    ['/m/d/', 'EISDIR'],
    ['/m/d/./', 'EISDIR'],
    ['/m/d/f/./', 'ENOTDIR'],
    ['/m/missing/./', 'ENOENT'],
  ])('is refused through ws.vfs for %s', async (path, code) => {
    // `x/` names a directory, so ws.vfs refuses to create a file there
    // before anything is looked up, as the shell's tee and truncate do.
    // Behind a dot the walk through it answers first, as GNU's does.
    const vfs = new RAMVFS()
    vfs.store.dirs.add('/')
    vfs.store.dirs.add('/d')
    vfs.store.files.set('/d/f', ENC.encode('x'))
    const ws = new Workspace({ '/m': vfs }, { mode: MountMode.WRITE })
    try {
      for (const write of [
        () => ws.vfs.write(path, 'y'),
        () => ws.vfs.append(path, ENC.encode('y')),
        () => ws.vfs.pwrite(path, ENC.encode('y'), 0),
        () => ws.vfs.truncate(path, 0),
      ]) {
        await expect(write()).rejects.toMatchObject({ code })
      }
      expect([...vfs.store.files.keys()]).toEqual(['/d/f'])
    } finally {
      await ws.close()
    }
  })
})

describe('hides answer before any policy', () => {
  it('a hide answers before any policy and leaves no record', async () => {
    const sealedReads: Policy = {
      preVfs: (c: VfsContext): Action | null =>
        !c.write && c.path.virtual === '/data/secret' ? { kind: 'deny', reason: 'sealed' } : null,
    }
    const ws = new Workspace(
      { '/data/': new RAMVFS() },
      { mode: MountMode.WRITE, policies: [sealedReads] },
    )
    try {
      await ws.shell('echo s > /data/secret')
      ws.createSession('veiled', { profile: { paths: { hide: ['/data/secret'] } } })
      const hidden: unknown = await ws.vfs
        .read('/data/secret', {}, 'veiled')
        .catch((e: unknown) => e)
      expect((hidden as { code?: string }).code).toBe('ENOENT')
      expect((hidden as { decision?: unknown }).decision ?? null).toBeNull()
      const denied: unknown = await ws.vfs.read('/data/secret').catch((e: unknown) => e)
      expect((denied as { decision?: { reason: string } }).decision?.reason).toBe('sealed')
    } finally {
      await ws.close()
    }
  })
})

it('keeps each postVfs decision on a zero-TTL walk', async () => {
  const seen: [string, string][] = []
  const policy: Policy = {
    postVfs(ctx) {
      seen.push([ctx.call.name, ctx.path.virtual])
      return ctx.call.name === 'stat' && ctx.path.virtual === '/r/a'
        ? { kind: 'deny', reason: 'blocked' }
        : null
    },
  }
  const ram = new RAMVFS()
  ram.store.files.set('/a', ENC.encode('hello'))
  const ws = new Workspace({ '/r/': ram }, { policies: [policy] })
  try {
    const result = await ws.shell('rg --max-depth 1 --files /r')
    expect(seen).toEqual([
      ['stat', '/r'],
      ['read_tree', '/r'],
      ['readdir', '/r'],
      ['stat', '/r/a'],
    ])
    expect(result.stdoutText).toBe('')
    expect(result.exitCode).toBe(2)
    expect(DEC.decode(result.stderr)).toContain('Permission denied')
  } finally {
    await ws.close()
  }
})

it.each([
  { when: 'during', registered: false, hook: 'postVfs' },
  { when: 'after', registered: false, hook: 'postVfs' },
  { when: 'during', registered: true, hook: 'postVfs' },
  { when: 'after', registered: true, hook: 'postVfs' },
  { when: 'during', registered: true, hook: 'preVfs' },
  { when: 'after', registered: true, hook: 'preVfs' },
])(
  'rechecks $hook activated $when a zero-TTL listing (registered $registered)',
  async ({ when, registered, hook }) => {
    const seen: [string, string][] = []
    let active = false
    const judge = (ctx: VfsContext): Action | null => {
      if (ctx.call.name === 'readdir' || ctx.call.name === 'stat')
        seen.push([ctx.call.name, ctx.path.virtual])
      return ctx.call.name === 'stat' ? { kind: 'deny', reason: 'blocked' } : null
    }
    const policy: Policy & SessionScopedMixin = {
      [SESSION_SCOPED]: true,
      wantsFor(method, sessionId) {
        return Promise.resolve(active && method === hook && sessionId === ws.defaultSessionId)
      },
      preVfs: judge,
      postVfs: judge,
    }
    const ram = new RAMVFS()
    ram.store.files.set('/a', ENC.encode('hello'))
    const ws = new Workspace({ '/r': ram })
    try {
      if (registered) ws.policies.add(policy)
      const activate = () => {
        active = true
        if (!registered) ws.policies.add(policy)
      }
      if (when === 'during') {
        const original = ram.readdir.bind(ram)
        ram.readdir = async (path) => {
          const rows = await original(path)
          ram.readdir = original
          activate()
          return rows
        }
      }
      const files = ws.vfs
      const readTree = dispatchedReadTree(files.dispatch, mountView(files), null, false)
      const [readdir, stat] = treeWalk(
        readTree,
        (path) => files.readdir(path),
        (path) => files.stat(path),
        false,
      )
      expect(await readdir(PathSpec.fromStrPath('/r'))).toEqual(['/r/a'])
      if (when === 'after') activate()
      await expect(stat(PathSpec.fromStrPath('/r/a'))).rejects.toMatchObject({ code: 'EACCES' })
      const expected = when === 'during' ? [['readdir', '/r']] : []
      expect(seen).toEqual([...expected, ['stat', '/r/a']])
    } finally {
      await ws.close()
    }
  },
)

it('rejects a level invalidated between the policy check and child lookup', async () => {
  const ram = new RAMVFS()
  ram.store.files.set('/a', ENC.encode('hello'))
  const ws = new Workspace({ '/r': ram })
  const files = ws.vfs
  const readTree = dispatchedReadTree(files.dispatch, mountView(files), null, false)
  const [readdir, stat] = treeWalk(
    readTree,
    (path) => files.readdir(path),
    (path) => files.stat(path),
    false,
  )
  const ask = ws.policies.wantsFor.bind(ws.policies)
  const check = vi.spyOn(ws.policies, 'wantsFor')
  try {
    expect(await readdir(PathSpec.fromStrPath('/r'))).toEqual(['/r/a'])
    check.mockImplementation((method, ...args) => {
      if (method !== 'postVfs') return ask(method, ...args)
      check.mockRestore()
      // The policy check resolves, then an update runs before the walker resumes.
      queueMicrotask(() => {
        queueMicrotask(() => {
          ws.policies.add({
            postVfs(ctx) {
              return ctx.call.name === 'stat' ? { kind: 'deny', reason: 'blocked' } : null
            },
          })
        })
      })
      return Promise.resolve(false)
    })
    await expect(stat(PathSpec.fromStrPath('/r/a'))).rejects.toMatchObject({ code: 'EACCES' })
  } finally {
    check.mockRestore()
    await ws.close()
  }
})

it('rechecks a zero-TTL sibling only after a write below the listed directory', async () => {
  const ram = new RAMVFS()
  ram.store.dirs.add('/d')
  ram.store.files.set('/d/a', ENC.encode('a'))
  ram.store.files.set('/d/b', ENC.encode('b'))
  const ws = new Workspace({ '/r': ram }, { mode: MountMode.WRITE })
  try {
    const files = ws.vfs
    const readTree = dispatchedReadTree(files.dispatch, mountView(files), null, false)
    const lookup = vi.fn((path: PathSpec) => files.stat(path))
    const [readdir, stat] = treeWalk(readTree, (path) => files.readdir(path), lookup, false)
    expect(await readdir(PathSpec.fromStrPath('/r/d'))).toEqual(['/r/d/a', '/r/d/b'])
    await files.write('/r/different', 'outside')
    expect((await stat(PathSpec.fromStrPath('/r/d/a'))).size).toBe(1)
    expect(lookup).not.toHaveBeenCalled()
    await files.write('/r/d/b', 'longer')
    expect((await stat(PathSpec.fromStrPath('/r/d/b'))).size).toBe(6)
    expect(lookup).toHaveBeenCalledTimes(1)
  } finally {
    await ws.close()
  }
})

it('rechecks a zero-TTL level after a link is redirected', async () => {
  const ram = new RAMVFS()
  for (const folder of ['/left', '/left/d', '/right', '/right/d']) ram.store.dirs.add(folder)
  ram.store.files.set('/left/d/a', ENC.encode('a'))
  ram.store.files.set('/right/d/a', ENC.encode('longer'))
  const ws = new Workspace({ '/r': ram }, { mode: MountMode.WRITE })
  try {
    const files = ws.vfs
    await ws.dispatch('symlink', '/r/link', [], { target: '/r/left' })
    const readTree = dispatchedReadTree(files.dispatch, mountView(files), null, false)
    const [readdir, stat] = treeWalk(
      readTree,
      (path) => files.readdir(path),
      (path) => files.stat(path),
      false,
    )
    expect(await readdir(PathSpec.fromStrPath('/r/link/d'))).toEqual(['/r/link/d/a'])
    await ws.dispatch('unlink', '/r/link')
    await ws.dispatch('symlink', '/r/link', [], { target: '/r/right' })
    expect((await stat(PathSpec.fromStrPath('/r/link/d/a'))).size).toBe(6)
  } finally {
    await ws.close()
  }
})

it.each([false, true])(
  'drops a zero-TTL level when its session hides a child (bound %s)',
  async (bound) => {
    const ram = new RAMVFS()
    ram.store.files.set('/a', ENC.encode('hello'))
    const ws = new Workspace({ '/r': ram })
    try {
      const files = bound ? (await ws.session('reader')).vfs : ws.vfs
      const readTree = dispatchedReadTree(files.dispatch, mountView(files), null, false)
      const [readdir, stat] = treeWalk(
        readTree,
        (path) => files.readdir(path),
        (path) => files.stat(path),
        false,
      )
      expect(await readdir(PathSpec.fromStrPath('/r'))).toEqual(['/r/a'])
      await ws.setSessionProfile(bound ? 'reader' : ws.defaultSessionId, {
        paths: { hide: ['/r/a'] },
      })
      await expect(stat(PathSpec.fromStrPath('/r/a'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readdir(PathSpec.fromStrPath('/r'))).toEqual([])
    } finally {
      await ws.close()
    }
  },
)

it('leaves the rest of a live pipe to the next reader under a postVfs policy', async () => {
  // A pipe's bytes come from the line's own writer; collecting them for a
  // postVfs policy would take what the next reader is owed.
  const ws = new Workspace({ '/ram': new RAMVFS() }, { policies: [{ postVfs: () => null }] })
  try {
    const result = await ws.shell(
      'f() { head -c 1 "$1"; echo; cat "$1"; }; f <(printf a; sleep 1; printf rest)',
    )
    expect(DEC.decode(result.stdout)).toBe('a\nrest')
  } finally {
    await ws.close()
  }
})

it('keeps the bytes of a copy from a pipe under file hooks', async () => {
  const ws = new Workspace(
    { '/ram': new RAMVFS() },
    {
      mode: MountMode.WRITE,
      policies: [{ preVfs: () => null, postVfs: () => null }],
    },
  )
  try {
    const ran = await ws.shell('cp <(printf x) /ram/out')
    expect(ran.exitCode).toBe(0)
    expect(DEC.decode(await ws.vfs.read('/ram/out'))).toBe('x')
  } finally {
    await ws.close()
  }
})

it('a write queued behind a stalled one never runs once its line is aborted', async () => {
  // rm waits for the path's writer hold; its line's abort releases it from
  // the queue, so the unlink never lands once the stalled write lets go.
  const store = new StalledWriteRAM()
  const ws = new Workspace({ '/data': [store, MountMode.WRITE] }, { mode: MountMode.WRITE })
  ws.createSession('other')
  try {
    await ws.shell('echo keep > /data/f')
    store.armed = true
    const stalled = ws.shell('echo new > /data/f')
    await vi.waitFor(() => {
      expect(store.calls).toBe(1)
    })
    const controller = new AbortController()
    const removing = ws.shell('rm /data/f', { sessionId: 'other', signal: controller.signal })
    await new Promise((resolve) => setTimeout(resolve, 20))
    controller.abort()
    await expect(removing).rejects.toMatchObject({ name: 'AbortError' })
    store.armed = false
    store.release()
    await stalled
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(DEC.decode((await ws.shell('cat /data/f')).stdout)).toBe('new\n')
  } finally {
    store.release()
    await ws.close()
  }
})

it('direct mount API reads keep two workspace contexts apart', async () => {
  const seen: (readonly [number, number | null])[] = []
  class ReplyRAM extends RAMVFS {
    override async read(): Promise<Uint8Array> {
      await Promise.resolve()
      seen.push([bodyLimit(), memoryRoom()])
      const data = await apiRequest('GET', 'https://body.test/reply', {
        read: 'bytes',
        errorOf: () => new Error('unexpected status'),
        fetchFn: () => Promise.resolve(new Response('xx')),
      })
      if (!(data instanceof Uint8Array)) throw new Error('expected bytes')
      return data
    }
  }
  const small = new Workspace(
    { '/body': new ReplyRAM() },
    { maxMemory: 1048576, maxBodyBytes: 2097152 },
  )
  const large = new Workspace(
    { '/body': new ReplyRAM() },
    { maxMemory: 4194304, maxBodyBytes: 8388608 },
  )
  try {
    await Promise.all([small.vfs.read('/body/file'), large.vfs.read('/body/file')])
    expect(seen.sort((a, b) => a[0] - b[0])).toEqual([
      [2097152, 1048576],
      [8388608, 4194304],
    ])
  } finally {
    await small.close()
    await large.close()
  }
})

it.each([
  [1024, 8192, ResponseTooLargeError],
  [4096, 1024, MemoryExhausted],
] as const)('deferred mount reads retain body %s and memory %s', async (body, memory, failure) => {
  const seen: (readonly [string, number, number | null])[] = []
  class ReplyTape extends Tape {
    override readonly cachesReads: boolean = false
    override read(): Promise<ByteSource> {
      async function* pages(): AsyncGenerator<Uint8Array> {
        try {
          yield ENC.encode('x')
          seen.push(['page', bodyLimit(), memoryRoom()])
          const result = await apiRequest('GET', 'https://body.test/page', {
            read: 'bytes',
            errorOf: () => new Error('unexpected status'),
            fetchFn: () => Promise.resolve(new Response('x'.repeat(2048))),
          })
          if (!(result instanceof Uint8Array)) throw new Error('expected bytes')
          yield result
        } finally {
          seen.push(['close', bodyLimit(), memoryRoom()])
        }
      }
      return Promise.resolve(pages())
    }
  }
  const ws = new Workspace({ '/body': new ReplyTape() }, { maxBodyBytes: body, maxMemory: memory })
  try {
    const result = await ws.vfs.read('/body/a.txt', { stream: true })
    if (result instanceof Uint8Array) throw new Error('expected stream')
    await expect(pullAll(result)).rejects.toBeInstanceOf(failure)
    expect(seen).toEqual([
      ['page', body, memory],
      ['close', body, memory],
    ])
  } finally {
    await ws.close()
  }
})

it('has every machine but the one serving a write wait it out', async () => {
  const clock = new ManualClock()
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE, clock })
  try {
    clock.advance(1)
    const changes = ws.registry.changes
    const served = new Map([['/data', 0]])
    await SERVED_BY.run('box', () => ws.vfs.write('/data/a', new TextEncoder().encode('x')))
    await ws.vfs.read('/data/a')
    await changes.waitOut(served, 'box')
    expect(clock.monotonic()).toBe(1)
    await changes.waitOut(served, 'gpu')
    expect(clock.monotonic()).toBe(2)
    await ws.vfs.write('/data/b', new TextEncoder().encode('y'))
    await changes.waitOut(served, 'box')
    expect(clock.monotonic()).toBe(3)
  } finally {
    await ws.close()
  }
})

it('has a write through a link waited out where it lands', async () => {
  const clock = new ManualClock()
  const ws = new Workspace({ '/data': new RAMVFS() }, { mode: MountMode.WRITE, clock })
  try {
    expect((await ws.shell('ln -s /data/f /alias')).exitCode).toBe(0)
    clock.advance(1)
    await ws.vfs.write('/alias', new TextEncoder().encode('x'))
    await ws.registry.changes.waitOut(new Map([['/data', 0]]), 'box')
    expect(clock.monotonic()).toBe(2)
  } finally {
    await ws.close()
  }
})

describe('a mount point is a folder of the directory it sits in', () => {
  it('counts one link for it, once whether the store above holds it or not', async () => {
    const outer = new RAMVFS()
    outer.loadState({ type: 'ram', files: {}, dirs: ['/', '/held', '/s'] })
    const ws = new Workspace(
      { '/d': outer, '/d/m': new RAMVFS(), '/d/held': new RAMVFS(), '/d/x/y': new RAMVFS() },
      { mode: MountMode.WRITE },
    )
    try {
      const result = await ws.shell(
        "stat -c '%h %n' /d /d/x /d/m; find /d -maxdepth 1 -type d -printf '%n %p\\n'",
      )
      expect(result.stdoutText).toBe(
        '6 /d\n3 /d/x\n2 /d/m\n6 /d\n2 /d/held\n2 /d/m\n2 /d/s\n3 /d/x\n',
      )
    } finally {
      await ws.close()
    }
  })
})

describe('a link change moves the time of the folder it is in', () => {
  it('moves it for a link made, removed or renamed', async () => {
    const ws = new Workspace({ '/d': new RAMVFS() }, { mode: MountMode.WRITE })
    const old = "touch -d '2000-01-01 00:00:00' /d/f; "
    const year = "stat -c '%y' /d/f | cut -c1-4"
    try {
      await ws.shell('mkdir /d/f')
      const out: string[] = []
      for (const change of [
        'ln -s /x /d/f/l',
        'rm /d/f/l',
        "ln -s /x /d/f/m && touch -d '2000-01-01 00:00:00' /d/f && mv /d/f/m /d/f/n",
      ]) {
        const result = await ws.shell(`${old}${change} && ${year}`)
        out.push(result.stdoutText)
      }
      expect(out).toHaveLength(3)
      expect(out.every((line) => line !== '')).toBe(true)
      expect(out).not.toContain('2000\n')
    } finally {
      await ws.close()
    }
  })
})
