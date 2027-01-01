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

import { afterEach, describe, expect, it } from 'vitest'
import { commandScope } from '../../../cache/index/scope.ts'
import { currentCaller, bindCaller, setMountGate } from '../../../context/session_context.ts'
import { eacces, enoent } from '../../../errors/fs.ts'
import { GlobLimitError } from '../../../errors/types.ts'
import { yieldBytes } from '../../../io/stream.ts'
import { type ByteSource, IOResult, materialize, OpReport } from '../../../io/types.ts'
import { Channel } from '../../../shell/console/types.ts'
import { RecentChanges } from '../../../mount/changes.ts'
import type { Policy } from '../../../policy/base.ts'
import type { VfsContext } from '../../../policy/types.ts'
import type { DispatchFn } from '../../../runtime/types.ts'
import { BatchedRAM, HeldRAM, readers } from '../../../test-utils.ts'
import { FileStat, FileType, Limit, MountMode, PathSpec } from '../../../types.ts'
import { ManualClock } from '../../../utils/clock.ts'
import { stripSlash } from '../../../stdlib/str.ts'
import { RAMVFS } from '../../../vfs/ram/ram.ts'
import type { Handed } from '../../../vfs/types.ts'
import { ReadBatch } from '../../../workspace/dispatcher/read_batch.ts'
import { Files } from '../../../workspace/files.ts'
import type { MountRow } from '../../../workspace/types.ts'
import { Workspace } from '../../../workspace/workspace/workspace.ts'
import type { Context } from '../../types.ts'
import { WALK_ROWS, READ_AHEAD_BYTES } from '../../../workspace/planner/constants.ts'
import {
  type CommandFiles,
  commandFiles,
  dirAwareStat,
  dirAwareStream,
  fileSize,
  ReadAhead,
  resolveOrEmpty,
  withReading,
} from './files.ts'
import type { HeldFile } from '../../../workspace/dispatcher/types.ts'
import { gzip } from '../../../../tests/fixtures/gzip.ts'

const ENC = new TextEncoder()
const DEC = new TextDecoder()
const open: Workspace[] = []

afterEach(async () => {
  for (const ws of open.splice(0)) await ws.close()
})

const at = (virtual: string): PathSpec => PathSpec.fromStrPath(virtual)
const stat = (
  init: Partial<NonNullable<ConstructorParameters<typeof FileStat>[0]>> = {},
): FileStat => new FileStat({ name: 'f', type: FileType.FILE, ...init })

// A keyed store: a directory is explicit or implied by deeper keys, and its
// stat describes both, as a store's stat must.
interface Backend {
  stored?: Record<string, string>
  implicit?: readonly string[]
  explicit?: readonly string[]
  listing?: (p: PathSpec) => Promise<string[]>
}

// eslint-disable-next-line @typescript-eslint/require-await, require-yield
async function* throwing(err: Error): AsyncIterable<Uint8Array> {
  throw err
}

function keyed(backend: Backend, calls: string[] = []): DispatchFn {
  const { stored = {}, implicit = [], explicit = [] } = backend
  const done = (value: unknown): Promise<[unknown, IOResult]> =>
    Promise.resolve([value, new IOResult()])
  const names = [...implicit, ...explicit, ...Object.keys(stored)]
  const listing =
    backend.listing ??
    ((p: PathSpec) => {
      const target = `/${stripSlash(p.virtual)}`
      return Promise.resolve(
        names.filter((n) => (n.slice(0, n.lastIndexOf('/')) || '/') === target),
      )
    })
  return (name, p, _args, kwargs = {}) => {
    calls.push(`${name} ${p.virtual}`)
    const hit = stored[p.virtual]
    if (name === 'readdir') return listing(p).then(done)
    if (name === 'stat' && (explicit.includes(p.virtual) || implicit.includes(p.virtual)))
      return done(new FileStat({ name: p.virtual, type: FileType.DIRECTORY }))
    if (name === 'stat') return done(hit === undefined ? null : stat({ size: hit.length }))
    if (name !== 'read') return done(null)
    if (kwargs.stream === true)
      return done(hit === undefined ? throwing(enoent(p)) : yieldBytes(ENC.encode(hit)))
    return hit === undefined ? Promise.reject(enoent(p)) : done(ENC.encode(hit))
  }
}

function answering(st: FileStat, now: FileStat = st, warm = false): DispatchFn {
  return (name, _p, _args, kwargs = {}) =>
    Promise.resolve([
      name === 'read' ? (warm ? true : null) : kwargs.fresh === true ? now : st,
      new IOResult(),
    ])
}

interface Mounts {
  prefixes?: string[]
  row?: MountRow | null
  signal?: AbortSignal
}

function contextFor(
  dispatch: DispatchFn,
  { prefixes = [], row = null, signal }: Mounts = {},
): Context {
  const rows = [...(row === null ? [] : [row]), ...prefixes.filter((p) => p !== row?.prefix)]
  const vfs = new Files(dispatch, readers(rows), null, { logOps: false })
  return { stdin: null, flags: {}, cwd: at('/'), vfs, ...(signal === undefined ? {} : { signal }) }
}

// The command's files as the factory hands them to a builder on a mount.
function guarded(ctx: Context): Promise<CommandFiles> {
  const reading = withReading(ctx, { split: true, stream: null })
  return setMountGate('/', MountMode.WRITE, () => Promise.resolve(commandFiles(reading)))
}

async function drain(stream: AsyncIterable<Uint8Array>): Promise<string> {
  let text = ''
  for await (const chunk of stream) text += DEC.decode(chunk)
  return text
}

describe('commandFiles', () => {
  it('reads the stored bytes on a mount, and across mounts renders after a stat', async () => {
    const calls: [string, unknown][] = []
    const backend = keyed({ stored: { '/f': 'x' }, explicit: ['/d'] })
    const dispatch: DispatchFn = (name, p, args, kwargs) => {
      calls.push([name, kwargs ?? {}])
      return backend(name, p, args, kwargs)
    }
    const onMount = await guarded(contextFor(dispatch))
    const across = commandFiles(contextFor(dispatch))
    expect(DEC.decode(await materialize(onMount.read(at('/f'))))).toBe('x')
    expect(DEC.decode(await materialize(across.read(at('/f'))))).toBe('x')
    await expect(materialize(across.read(at('/d')))).rejects.toMatchObject({ code: 'EISDIR' })
    expect(calls).toEqual([
      ['read', { stream: true, filetype: null, offset: 0, size: null }],
      ['stat', {}],
      ['read', { stream: true }],
      ['stat', {}],
    ])
  })

  // Mirrors test_a_glob_past_its_mounts_limit_is_refused_and_none_is_stdin.
  it('refuses a glob past its mount limit, on a mount or across, none as stdin', async () => {
    const dispatch = keyed({ stored: { '/f0.txt': '', '/f1.txt': '', '/f2.txt': '' } })
    const row = { prefix: '/', kind: 'ram', mode: MountMode.WRITE, walkLimit: 2 }
    const roomyRow = { ...row, walkLimit: 3 }
    const word = new PathSpec({
      virtual: '/*.txt',
      directory: '/',
      vfsPath: '*.txt',
      pattern: '*.txt',
      resolved: false,
    })
    const capped = await guarded(contextFor(dispatch, { row, prefixes: ['/'] }))
    const roomy = await guarded(contextFor(dispatch, { row: roomyRow, prefixes: ['/'] }))
    const across = commandFiles(contextFor(dispatch, { row, prefixes: ['/'] }))
    for (const files of [capped, across]) {
      await expect(resolveOrEmpty(files, [word])).rejects.toThrow(new GlobLimitError('/*.txt', 2))
    }
    expect(await resolveOrEmpty(roomy, [word])).toHaveLength(3)
    expect(await resolveOrEmpty(capped, [])).toEqual([])
  })
})

// Simulate a missing name with synthetic children, a driver error or a refusal.
const fabricated = (p: PathSpec) =>
  Promise.resolve(stripSlash(p.virtual) === '' ? ['/real.txt'] : [`${p.virtual}/tables`])
const driver = () => Promise.reject(new Error("Table 'nope.txt' was not found"))
const refusing = (p: PathSpec) => Promise.reject(eacces(p.virtual))

describe('dirAwareStat and dirAwareStream', () => {
  it('closes the reader when stopped', async () => {
    const ctx = contextFor(keyed({ stored: { '/f': 'xy' } }))
    const closed: string[] = []
    async function* read(path: PathSpec): AsyncIterable<Uint8Array> {
      try {
        yield* yieldBytes(ENC.encode('x'))
        yield* yieldBytes(ENC.encode('y'))
      } finally {
        closed.push(path.virtual)
      }
    }
    const files = { ...commandFiles(ctx), read }
    for await (const chunk of dirAwareStream(files, ctx)(at('/f'))) {
      expect(chunk).toEqual(ENC.encode('x'))
      break
    }
    expect(closed).toEqual(['/f'])
  })

  it.each([
    ['an implicit directory', { implicit: ['/sub'] }, [], '/sub', 'EISDIR'],
    ['a namespace-only mount parent', {}, ['/ghost/alpha/'], '/ghost', 'EISDIR'],
    ['a path the namespace does not know either', {}, ['/else/alpha/'], '/ghost', 'ENOENT'],
    ['a path with fabricated children', { listing: fabricated }, [], '/nope.txt', 'ENOENT'],
    ['a driver error on the probe listing', { listing: driver }, [], '/nope.txt', 'ENOENT'],
    [
      'a path whose parent refuses a listing',
      { listing: refusing },
      [],
      '/locked/nope.txt',
      'ENOENT',
    ],
  ])('judge %s', async (_, backend: Backend, prefixes, path, code) => {
    const calls: string[] = []
    const ctx = contextFor(keyed(backend, calls), { prefixes })
    const files = await guarded(ctx)
    await expect(dirAwareStat(files, ctx)(at(path))).rejects.toMatchObject({ code })
    await expect(drain(dirAwareStream(files, ctx)(at(path)))).rejects.toMatchObject({ code })
    expect(calls.filter((call) => call.startsWith('read '))).toEqual([])
    expect(calls.filter((call) => call.startsWith('readdir '))).toEqual([])
  })
})

// The stop an operand's work is handed (`eachOperand`) fires while the stat
// before its read is out: once the stat lands, the read is never sent, on a
// mount, where the directory check stats, and across mounts, where the read
// itself stats first too.
describe('a read stopped while its stat is out', () => {
  it.each([
    ['on a mount, through the directory check', 'mount'],
    ['across mounts, through the directory check', 'across'],
    ['across mounts, through the read itself', 'read'],
  ] as const)('sends no read (%s)', async (_, how) => {
    const calls: string[] = []
    const backend = keyed({ stored: { '/f': 'x' } }, calls)
    let release!: () => void
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const dispatch: DispatchFn = async (name, p, args, kwargs) => {
      const answer = backend(name, p, args, kwargs)
      if (name === 'stat') await held
      return answer
    }
    const ctx = contextFor(dispatch)
    const files = how === 'mount' ? await guarded(ctx) : commandFiles(ctx)
    const stop = new AbortController()
    const reading = drain(
      how === 'read'
        ? files.read(at('/f'), 0, null, stop.signal)
        : dirAwareStream(files, ctx)(at('/f'), stop.signal),
    )
    for (let turn = 0; turn < 200 && !calls.includes('stat /f'); turn++) {
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    stop.abort()
    release()
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
    expect(calls).toEqual(['stat /f'])
  })
})

describe('the abort guard', () => {
  it('forwards every call while the signal is quiet and starts none once it fired', async () => {
    const calls: string[] = []
    const controller = new AbortController()
    const dispatch = keyed({ stored: { '/data/a': 'x' } }, calls)
    const files = await guarded(contextFor(dispatch, { signal: controller.signal }))
    await files.unlink(at('/data/a'))
    await materialize(files.read(at('/data/a')))
    expect(calls).toEqual(['unlink /data/a', 'read /data/a'])
    controller.abort(new Error('released'))
    await expect(files.unlink(at('/data/b'))).rejects.toMatchObject({
      name: 'AbortError',
      cause: { message: 'released' },
    })
    // A presence fact or a pushed-down line answer is still a request on an API mount.
    const p = at('/t')
    for (const call of [
      () => files.write(p, new Uint8Array()),
      () => materialize(files.read(p)),
      () => materialize(files.read(p, 0, 1)),
      () => files.readdir(p),
      () => files.stat(p),
      () => files.exists(p),
      () => files.readTree(p),
      () => files.firstLines(p, 1),
      () => files.lastLines(p, 1),
      () => files.lineCount(p),
      () => files.follow(p, 1, 1),
    ])
      await expect(call()).rejects.toMatchObject({ name: 'AbortError' })
    expect(calls).toHaveLength(2)
  })
})

describe('fileSize', () => {
  it.each([false, true])('does not refresh unknown sizes, opened=%s', async (opened) => {
    const row = stat()
    const dispatch: DispatchFn = (name, _path, _args, kwargs = {}) => {
      expect(kwargs.fresh).not.toBe(true)
      return Promise.resolve([name === 'read' ? null : row, new IOResult()])
    }
    const ctx = contextFor(dispatch)
    await setMountGate('/', MountMode.WRITE, async () => {
      expect(await fileSize(commandFiles(ctx), ctx, opened)(at('/f'))).toBeNull()
    })
  })

  it('keeps custom reading bytes instead of raw sizes and ranges', async () => {
    const calls: string[] = []
    const ctx = contextFor(keyed({ stored: { '/f': 'raw' } }, calls), {
      row: { prefix: '/', kind: 'ram', mode: MountMode.WRITE, calls: new Set(['read_range']) },
    })
    await setMountGate('/', MountMode.WRITE, async () => {
      expect(commandFiles(ctx).answers('read_range')).toBe(true)
      const run = withReading(ctx, {
        split: true,
        stream: () => yieldBytes(ENC.encode('raw rendered')),
      })
      const files = commandFiles(run)
      expect(files.answers('read_range')).toBe(false)
      expect(await fileSize(files, run, true)(at('/f'))).toBeNull()
      expect(await materialize(files.read(at('/f')))).toEqual(ENC.encode('raw rendered'))
    })
    expect(calls).toEqual([])
  })

  it.each([
    [7, 7, 7],
    [7, 9, null],
    [0, 0, null],
  ])('checks opened size %s against current size %s', async (size, now, expected) => {
    const ctx = contextFor(answering(stat({ size, mode: 0o644 }), stat({ size: now, mode: 0o644 })))
    await setMountGate('/', MountMode.WRITE, async () => {
      expect(await fileSize(commandFiles(ctx), ctx, true)(at('/f'))).toBe(expected)
    })
  })

  it.each([
    ['a store file', stat({ size: 7 }), undefined, false, false, 7],
    ['a file whose size moved', stat({ size: 7 }), stat({ size: 9 }), false, false, null],
    ['a file the read cache holds', stat({ size: 7 }), undefined, true, false, null],
    ['a path pinned to a revision', stat({ size: 7 }), undefined, false, true, null],
    ['a file with permission bits', stat({ size: 7, mode: 0o644 }), undefined, false, false, null],
    ['a file of unknown size', stat(), undefined, false, false, null],
    ['a device', stat({ type: FileType.CHAR_DEVICE, size: 0 }), undefined, false, false, null],
  ])('answers %s', async (_, st, now, warm, pinned, size) => {
    const ctx = contextFor(answering(st, now, warm))
    const bound = fileSize(await guarded(ctx), ctx)
    const pins = pinned ? new Map([['/f', 'v1']]) : null
    expect(
      await bindCaller({ ...currentCaller(), revisions: { map: pins } }, () => bound(at('/f'))),
    ).toBe(size)
  })
})

class ResizedRAM extends RAMVFS {
  override async stat(path: PathSpec): Promise<FileStat> {
    const row = await super.stat(path)
    this.store.files.set('/f', ENC.encode('abcdefg'))
    return new FileStat({
      name: row.name,
      type: row.type,
      size: row.size,
      fingerprint: `v${String(row.size)}`,
    })
  }
}

it.each([
  ['tail -c 2', 'abcde', 'fg'],
  ['tail -c 2', '', 'fg'],
  ['wc -c', 'abcde', '7 /m/f\n'],
  ['wc -c', '', '7 /m/f\n'],
])('%s sees growth from "%s" despite a fingerprint', async (command, initial, expected) => {
  const vfs = new ResizedRAM()
  vfs.store.files.set('/f', ENC.encode(initial))
  const ws = new Workspace({ '/m': vfs })
  open.push(ws)
  const result = await ws.shell(`${command} /m/f`)
  expect([result.exitCode, DEC.decode(result.stdout)]).toEqual([0, expected])
})

class ProbedRAM extends RAMVFS {
  override pinsRanges(): boolean {
    return true
  }
  probes = 0
  stamp: string | null
  readonly windows: [number, number | null, string | undefined][] = []

  constructor(stamp: string | null) {
    super()
    this.stamp = stamp
    this.store.files.set('/f', ENC.encode('abcde'))
  }

  override async stat(path: PathSpec): Promise<FileStat> {
    this.probes++
    const row = await super.stat(path)
    return new FileStat({ name: row.name, type: row.type, size: row.size, fingerprint: this.stamp })
  }

  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
    signal?: AbortSignal,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    expect(handed?.version ?? null).toBe(this.stamp)
    this.windows.push([offset, size, handed?.version])
    return super.read(path, handed, offset, size, signal)
  }
}

it.each([
  ['v1', 1],
  [null, 2],
] as const)('reuses only this command’s versioned stat (%s)', async (stamp, requests) => {
  const vfs = new ProbedRAM(stamp)
  const ws = new Workspace({ '/m': vfs })
  open.push(ws)
  expect(DEC.decode((await ws.shell('tail -c 2 /m/f')).stdout)).toBe('de')
  expect(vfs.probes).toBe(requests)
  expect(vfs.windows).toEqual([[3, 2, stamp ?? undefined]])
  expect(DEC.decode((await ws.shell('wc -c /m/f')).stdout)).toBe('5 /m/f\n')
  expect(vfs.probes).toBe(requests + 2)
})

class EmptyReadRAM extends ProbedRAM {
  readonly replaceWithDirectory: boolean

  constructor(replaceWithDirectory: boolean) {
    super('v1')
    this.replaceWithDirectory = replaceWithDirectory
    this.store.files.set('/f', new Uint8Array())
  }

  override readProvesFile(): boolean {
    return !this.replaceWithDirectory
  }

  override async stat(path: PathSpec): Promise<FileStat> {
    const row = await super.stat(path)
    if (this.probes === 1 && this.replaceWithDirectory) {
      this.store.files.delete('/f')
      this.store.dirs.add('/f')
    }
    return row
  }

  override read(
    _path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<Uint8Array> {
    this.windows.push([offset, size, handed?.version])
    return Promise.resolve(new Uint8Array())
  }
}

it('tail reads an empty file without rechecking its seek size', async () => {
  const vfs = new EmptyReadRAM(false)
  const ws = new Workspace({ '/m': vfs })
  open.push(ws)
  const result = await ws.shell('tail -c 2 /m/f')
  expect([result.exitCode, DEC.decode(result.stdout)]).toEqual([0, ''])
  expect(vfs.windows).toEqual([[0, null, undefined]])
  expect(vfs.probes).toBe(1)
})

it('tail rechecks when a directory also reads as empty', async () => {
  const ws = new Workspace({ '/m': new EmptyReadRAM(true) })
  open.push(ws)
  const result = await ws.shell('tail -c 2 /m/f')
  expect(result.exitCode).toBe(1)
  expect(DEC.decode(result.stderr)).toContain('Is a directory')
})

describe.each([
  ['ENOENT', enoent],
  ['EACCES', eacces],
] as const)('a probed empty file whose read reports %s', (code, error) => {
  class FailedReadRAM extends EmptyReadRAM {
    override read(path: PathSpec): never {
      throw error(path)
    }
  }

  it.each(['file', 'directory', 'gone'])('rechecks the current type (%s)', async (current) => {
    const vfs = new FailedReadRAM(false)
    const ws = new Workspace({ '/m': vfs })
    open.push(ws)
    await commandScope(async () => {
      await ws.dispatch('stat', '/m/f')
      if (current !== 'file') vfs.store.files.delete('/f')
      if (current === 'directory') vfs.store.dirs.add('/f')
      await expect(ws.dispatch('read', '/m/f')).rejects.toMatchObject({
        code: current === 'directory' ? 'EISDIR' : code,
      })
      expect(vfs.probes).toBe(2)
      if (current === 'directory') {
        const row = (await ws.dispatch('stat', '/m/f')) as FileStat
        expect(row.type).toBe(FileType.DIRECTORY)
      }
    })
  })
})

it.each([true, false])('refreshes after a drop or explicit poll (drop=%s)', async (drop) => {
  const vfs = new ProbedRAM('v1')
  const ws = new Workspace({ '/m': vfs })
  open.push(ws)
  await commandScope(async () => {
    const first = (await ws.dispatch('stat', '/m/f')) as FileStat
    vfs.store.files.set('/f', ENC.encode('abcdef'))
    vfs.stamp = 'v2'
    if (drop) await ws.registry.dropCaches()
    const second = (await ws.dispatch('stat', '/m/f', [], {
      fresh: true,
      reuse_probe: drop,
    })) as FileStat
    expect([first.size, second.size, vfs.probes]).toEqual([5, 6, 2])
  })
})

it('warms the operands after a glob read', async () => {
  const vfs = new BatchedRAM()
  const names = Array.from({ length: 12 }, (_, i) => `/f${String(i).padStart(2, '0')}`)
  for (const name of names) vfs.store.files.set(name, ENC.encode('x\n'))
  const ws = new Workspace({ '/r': vfs }, { cache: {} })
  open.push(ws)
  const out = await ws.shell('cat /r/f*')
  expect(DEC.decode(out.stdout)).toBe('x\n'.repeat(12))
  const warmed = names.slice(1).map((name) => `/r${name}`)
  expect(vfs.reads).toEqual(['/r/f00'])
  expect(vfs.batches).toEqual([warmed.slice(0, 8), warmed.slice(8)])
})

// Twin of test_a_batch_read_ahead_outlives_a_hosts_drop.
it.each(['in flight', 'kept'])(
  "reads no file of a batch again after a host's drop, %s",
  async (when) => {
    const names = Array.from({ length: 12 }, (_, i) => `/f${String(i).padStart(2, '0')}`)
    let drop = (): Promise<void> => Promise.resolve()
    const dropped: Promise<void>[] = []
    class DroppedRAM extends BatchedRAM {
      override async batchRead(paths: PathSpec[]): Promise<Map<string, Uint8Array>> {
        const bodies = await super.batchRead(paths)
        const landed = new Promise<void>((resolve) => {
          if (when === 'in flight') resolve(drop())
          else
            setImmediate(() => {
              resolve(drop())
            })
        })
        dropped.push(landed)
        if (when === 'in flight') await landed
        return bodies
      }
    }
    const vfs = new DroppedRAM()
    for (const name of names) vfs.store.files.set(name, ENC.encode('x\n'))
    const ws = new Workspace({ '/r': vfs }, { cache: {} })
    open.push(ws)
    const outside = currentCaller()
    drop = () => bindCaller(outside, () => ws.registry.dropCaches())
    const out = await ws.shell('cat /r/f*')
    expect(DEC.decode(out.stdout)).toBe('x\n'.repeat(12))
    const warmed = names.slice(1).map((name) => `/r${name}`)
    expect(vfs.reads).toEqual(['/r/f00'])
    expect(vfs.batches).toEqual([warmed.slice(0, 8), warmed.slice(8)])
    // The next command asks for all of them again.
    await Promise.all(dropped)
    await ws.shell('cat /r/f*')
    expect(vfs.batches.slice(2).flat()).toEqual(warmed)
  },
)

// Twin of test_a_glob_read_with_no_cache_reads_each_file_once: a mount that
// caches reads, in a workspace with no cache to keep them, warms nothing,
// since a warmed file would be read again. The files are held for the command
// instead, as on a mount that holds its data locally: the first is read on its
// own, before the command knows its mount holds, and the rest in one batch.
it('reads each file of a glob once with no cache', async () => {
  const vfs = new BatchedRAM()
  const names = Array.from({ length: 12 }, (_, i) => `/f${String(i).padStart(2, '0')}`)
  for (const name of names) vfs.store.files.set(name, ENC.encode('x\n'))
  const ws = new Workspace({ '/r': vfs })
  open.push(ws)
  const out = await ws.shell('cat /r/f*')
  expect(DEC.decode(out.stdout)).toBe('x\n'.repeat(12))
  expect(vfs.reads).toEqual(['/r/f00'])
  expect(vfs.batches).toEqual([names.slice(1).map((name) => `/r${name}`)])
})

// A live source standing in for a remote one: its reads no cache keeps.
class LiveRAM extends BatchedRAM {
  override readonly cachesReads: boolean = false
}

// Twin of test_a_glob_read_on_a_live_source_reads_ahead_its_files: a live
// source is read ahead as a mount that holds its data is, the files after the
// first going out together, each handed out once, in a workspace with a cache
// or with none.
it.each([
  ['none', {}],
  ['kept', { cache: {} }],
])('reads ahead on a live source with %s cache', async (_name, options) => {
  const vfs = new LiveRAM()
  const names = Array.from({ length: 12 }, (_, i) => `/f${String(i).padStart(2, '0')}`)
  for (const name of names) vfs.store.files.set(name, ENC.encode('x\n'))
  const ws = new Workspace({ '/r': vfs }, options)
  open.push(ws)
  const out = await ws.shell('cat /r/f*')
  expect(DEC.decode(out.stdout)).toBe('x\n'.repeat(12))
  expect(vfs.reads).toEqual(['/r/f00'])
  expect(vfs.batches).toEqual([names.slice(1).map((name) => `/r${name}`)])
})

class ReadIntentRAM extends RAMVFS {
  readonly intent: boolean[] = []
  private readerReady = false

  override async stat(path: PathSpec): Promise<FileStat> {
    // Hold the copy until the reader has asked for stdin. Production
    // dispatch never waits and may legitimately win this race.
    if (path.virtual === '/r/ready') {
      const pipe = currentCaller().session?.jobWaits?.output.target.pipeFor(Channel.STDOUT)
      if (!pipe) throw new Error('expected a pipeline writer')
      await pipe.asked()
      this.readerReady = true
    }
    return super.stat(path)
  }

  override async read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> {
    if (path.virtual === '/r/ready') {
      expect(this.readerReady).toBe(true)
      this.readerReady = false
    }
    this.intent.push(handed?.consumeAll === true)
    return await (super.read(path, handed, offset, size) as Promise<ByteSource>)
  }
}

it('requests the whole stream only for readers that need EOF', async () => {
  const vfs = new ReadIntentRAM()
  vfs.store.files.set('/ready', ENC.encode('one\ntwo\n'))
  vfs.store.files.set('/f.gz', await gzip(ENC.encode('one\ntwo\n')))
  vfs.store.files.set('/f', ENC.encode('one\ntwo\n'))
  const ws = new Workspace({ '/r': vfs })
  open.push(ws)
  for (const line of [
    'wc -l /r/f',
    'sha256sum /r/f',
    'gzip -l /r/f.gz',
    'cat /r/f | head -c 1',
    'cat /r/ready | wc -c',
    'tail -n +1 /r/ready | wc -c',
    'cat /r/f | head -c 1 | wc -c',
    'cat /r/f | wc -c /r/f',
    'grep -m1 one /r/f',
    'wc -c /r/f',
  ]) {
    const out = await ws.shell(line)
    expect([out.exitCode, DEC.decode(out.stderr)]).toEqual([0, ''])
  }
  expect(vfs.intent).toEqual([true, true, true, false, true, false, false, false, false])
})

class PagedRAM extends RAMVFS {
  pulls = 0

  override async stat(path: PathSpec): Promise<FileStat> {
    return (await super.stat(path)).with({ size: null })
  }

  override async *read(path: PathSpec, handed?: Handed): AsyncIterable<Uint8Array> {
    const data = await materialize(await super.read(path, handed))
    for (let start = 0; start < data.byteLength; start += 4) {
      this.pulls++
      yield data.subarray(start, start + 4)
    }
  }
}

it('does not request another page to fill a closed pipe', async () => {
  const vfs = new PagedRAM()
  vfs.store.files.set('/f', ENC.encode('one\ntwo\n'))
  const ws = new Workspace({ '/r': vfs })
  open.push(ws)
  const prefix = await ws.shell('cat /r/f | head -n 1')
  expect([DEC.decode(prefix.stdout), prefix.exitCode, vfs.pulls]).toEqual(['one\n', 0, 1])
  const whole = await ws.shell('cat /r/f | wc -l')
  expect([DEC.decode(whole.stdout), whole.exitCode, vfs.pulls]).toEqual(['2\n', 0, 3])
})

class WindowedRAM extends RAMVFS {
  pipeCopies: string[] = []
  fetched = 0

  override async *read(path: PathSpec, handed?: Handed): AsyncIterable<Uint8Array> {
    if (handed?.checkRemaining !== undefined) this.pipeCopies.push(path.virtual)
    const data = await materialize(await super.read(path, handed))
    this.fetched++
    yield data.subarray(0, 65536)
    handed?.checkRemaining?.(data.byteLength - 65536)
    this.fetched++
    yield data.subarray(65536)
  }
}

it('keeps a redirected copy independent of the stage pipe', async () => {
  const vfs = new WindowedRAM()
  for (const path of ['/f', '/g']) vfs.store.files.set(path, ENC.encode('x'.repeat(65537)))
  const ws = new Workspace({ '/r': vfs, '/out': [new RAMVFS(), MountMode.WRITE] })
  open.push(ws)
  const out = await ws.shell(
    '{ cat /r/g > /out/saved & wait; cat /r/f; } | head -c1; wc -c < /out/saved',
  )
  expect([DEC.decode(out.stdout), DEC.decode(out.stderr)]).toEqual(['x65537\n', ''])
  const redirected = await ws.shell('{ exec > /out/other; cat /r/g; } | wc -c')
  expect(DEC.decode(redirected.stderr)).toBe('')
  expect(vfs.pipeCopies).toEqual(['/r/f'])
})

it.each(['cat', 'cat -u', 'tail -n +1'])(
  'stops %s before fetching bytes that cannot fit',
  async (writer) => {
    const vfs = new WindowedRAM()
    vfs.store.files.set('/f', ENC.encode('x'.repeat(65537)))
    const ws = new Workspace({ '/r': vfs })
    open.push(ws)
    const out = await ws.shell(`set -o pipefail; ${writer} /r/f | head -c1`)
    expect([DEC.decode(out.stdout), DEC.decode(out.stderr), out.exitCode]).toEqual(['x', '', 141])
    expect(vfs.fetched).toBe(1)
    const full = await ws.shell(`${writer} /r/f | wc -c`)
    expect([DEC.decode(full.stdout), full.exitCode]).toEqual(['65537\n', 0])
    expect(vfs.fetched).toBe(3)
  },
)

it.each(['wc -l', 'sha256sum', 'md5'])(
  'keeps the ordinary read path when %s feeds a pipe',
  async (command) => {
    const vfs = new ReadIntentRAM()
    vfs.store.files.set('/f', ENC.encode('one\ntwo\n'))
    const ws = new Workspace({ '/r': vfs })
    open.push(ws)
    const operand = `${command} /r/f`
    const standalone = await ws.shell(operand)
    const expected = DEC.decode(standalone.stdout)
    expect(standalone.exitCode).toBe(0)
    expect(expected.length).toBeGreaterThan(0)
    expect(vfs.intent).toEqual([true])
    for (const [line, whole] of [
      [`${operand} | cat`, false],
      [`echo | ${operand} |& cat`, false],
      [`echo | ${operand}`, true],
      [`echo "$(${operand})"`, true],
    ] as const) {
      vfs.intent.length = 0
      const result = await ws.shell(line)
      expect([result.exitCode, DEC.decode(result.stderr)]).toEqual([0, ''])
      expect(DEC.decode(result.stdout)).toBe(expected)
      expect(vfs.intent).toEqual([whole])
    }
  },
)

const denyC: Policy = {
  preVfs: (ctx: VfsContext) =>
    ctx.call.name === 'read' && ctx.path.virtual === '/r/c'
      ? { kind: 'deny', reason: 'sealed' }
      : null,
}

// Installs a policy refusing reads of c as its read-ahead reads c.
class SealingRAM extends RAMVFS {
  ws: Workspace | null = null

  override async read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> {
    if (path.virtual === '/r/c' && this.ws !== null) this.ws.policies.add(denyC)
    return await (super.read(path, handed, offset, size) as Promise<ByteSource>)
  }
}

// Twin of test_a_held_file_meets_a_policy_installed_after_it_was_read_ahead: c
// is read ahead while a policy refusing it is installed, so its read meets that
// policy instead of being answered from the held bytes.
it('makes a held file meet a policy installed after it was read ahead', async () => {
  const vfs = new SealingRAM()
  for (const name of ['a', 'b', 'c']) vfs.store.files.set(`/${name}`, ENC.encode(`${name}\n`))
  const ws = new Workspace({ '/r': vfs })
  open.push(ws)
  vfs.ws = ws
  const out = await ws.shell('cat /r/a /r/b /r/c')
  expect([out.exitCode, DEC.decode(out.stdout), DEC.decode(out.stderr)]).toEqual([
    1,
    'a\nb\n',
    'cat: /r/c: Permission denied\n',
  ])
})

// A live source that reads each file on its own, two at once; the read of f02
// waits until a read past its pair starts, or long past when one would.
class OneByOneLiveRAM extends RAMVFS {
  override readonly concurrentReads: number = 2
  override readonly local: boolean = false
  override readonly cachesReads: boolean = false
  readonly reads: string[] = []
  readonly waited: boolean[] = []

  override async read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> {
    this.reads.push(path.virtual)
    if (path.virtual === '/r/f02') {
      // Microtask turns, no timer.
      for (let turn = 0; turn < 1000 && !this.reads.includes('/r/f03'); turn++) {
        await Promise.resolve()
      }
      this.waited.push(this.reads.includes('/r/f03'))
    }
    return await (super.read(path, handed, offset, size) as Promise<ByteSource>)
  }
}

// Twin of
// test_a_live_source_read_file_by_file_holds_as_many_as_it_reads_at_once: each
// batch holds the two files the source reads at once, so a read waits on no
// more than the one read beside its own.
it('holds as many files of a live source read file by file as it reads at once', async () => {
  const vfs = new OneByOneLiveRAM()
  const names = Array.from({ length: 6 }, (_, i) => `/f${String(i).padStart(2, '0')}`)
  for (const name of names) vfs.store.files.set(name, ENC.encode('x\n'))
  const ws = new Workspace({ '/r': vfs })
  open.push(ws)
  const out = await ws.shell('cat /r/f*')
  expect(DEC.decode(out.stdout)).toBe('x\n'.repeat(6))
  expect([...vfs.reads].sort()).toEqual(names.map((name) => `/r${name}`))
  expect(vfs.waited).toEqual([false])
})

// Twin of test_a_glob_read_on_a_local_mount_is_answered_from_held_batches: the
// first batch only learns that the mount holds its data, so the first operand
// is read on its own; the read after it reads ahead from itself, every file the
// batch has room for.
it('answers a glob read on a local mount from held batches', async () => {
  const vfs = new HeldRAM()
  const names = Array.from({ length: 12 }, (_, i) => `/f${String(i).padStart(2, '0')}`)
  for (const name of names) vfs.store.files.set(name, ENC.encode('x\n'))
  const ws = new Workspace({ '/r': vfs })
  open.push(ws)
  const out = await ws.shell('cat /r/f*')
  expect(DEC.decode(out.stdout)).toBe('x\n'.repeat(12))
  expect(vfs.reads).toEqual(['/r/f00'])
  expect(vfs.batches).toEqual([names.slice(1).map((name) => `/r${name}`)])
})

// A search no hint narrows reads every file it lists, so it warms from its
// first file; one whose --include leaves files out warms the others and nothing
// it skips.
it.each<[line: string, reads: string[], batches: string[][]]>([
  [
    'grep -rc x /r/d',
    [],
    [
      ['00', '01', '02', '03', '04', '05', '06', '07'],
      ['08', '09', '10', '11'],
    ],
  ],
  ["grep -rc --include='f0[05]' x /r/d", [], [['00', '05']]],
])('warms ahead of a walk only while it reads what it lists: %s', async (line, reads, batches) => {
  const vfs = new BatchedRAM()
  vfs.store.dirs.add('/d')
  for (let i = 0; i < 12; i++) {
    vfs.store.files.set(`/d/f${String(i).padStart(2, '0')}`, ENC.encode('x\n'))
  }
  const ws = new Workspace({ '/r': vfs }, { cache: {} })
  open.push(ws)
  await ws.shell(line)
  expect(vfs.reads).toEqual(reads.map((n) => `/r/d/f${n}`))
  expect(vfs.batches).toEqual(batches.map((b) => b.map((n) => `/r/d/f${n}`)))
})

it.each([false, true])(
  'keeps pending reads but starts no new batch after pipe closure (cached %s)',
  async (cached) => {
    // The reader closes on f00. The next write is refused at f09.
    const vfs = new BatchedRAM()
    vfs.store.dirs.add('/d')
    const names = Array.from({ length: 12 }, (_, i) => `/d/f${String(i).padStart(2, '0')}`)
    for (const name of names) vfs.store.files.set(name, ENC.encode('zzz\n'))
    for (const name of ['/d/f00', '/d/f09'])
      vfs.store.files.set(name, ENC.encode('ada' + 'x'.repeat(65536) + '\n'))
    const ws = new Workspace({ '/r': vfs }, cached ? { cache: {} } : {})
    open.push(ws)
    const out = await ws.shell('rg -j1 ada /r/d | head -c1; echo "${PIPESTATUS[*]}"')
    expect([DEC.decode(out.stdout), DEC.decode(out.stderr)]).toEqual(['/0 0\n', ''])
    expect(vfs.batches).toEqual([names.slice(0, 8).map((name) => `/r${name}`)])
    expect(vfs.reads).toEqual(['/r/d/f08', '/r/d/f09'])
  },
)

// Twin of test_a_walk_on_a_local_mount_holds_ahead_while_it_reads_what_it_lists:
// the first batch, one file after two read in a row, only learns that the
// mount holds its data; the read that lands on it reads ahead from itself, and
// the pace doubles on each read a batch answers.
it.each<[line: string, reads: string[], batches: string[][]]>([
  [
    'grep -rc x /r/d',
    [],
    [
      ['00', '01', '02', '03', '04', '05', '06', '07'],
      ['08', '09', '10', '11'],
    ],
  ],
  ["grep -rc --include='f0[05]' x /r/d", [], [['00', '05']]],
])(
  'holds ahead of a walk on a local mount only while it reads what it lists: %s',
  async (line, reads, batches) => {
    const held = new HeldRAM()
    const printed: string[] = []
    for (const vfs of [held, new RAMVFS()]) {
      vfs.store.dirs.add('/d')
      for (let i = 0; i < 12; i++) {
        vfs.store.files.set(`/d/f${String(i).padStart(2, '0')}`, ENC.encode('x\n'))
      }
      const ws = new Workspace({ '/r': vfs })
      open.push(ws)
      printed.push(DEC.decode((await ws.shell(line)).stdout))
    }
    expect(printed[0]).toBe(printed[1])
    expect(held.reads).toEqual(reads.map((n) => `/r/d/f${n}`))
    expect(held.batches).toEqual(batches.map((b) => b.map((n) => `/r/d/f${n}`)))
  },
)

// Twin of test_a_walk_fetches_no_file_its_mounts_exclude_names_ahead: the
// walk leaves the excluded .bin files unread, and read-ahead, which warms what
// follows each read, fetches none of them either; a .bin named on the line is
// still read.
it.each([false, true])(
  'fetches no file the mount excludes ahead of a walk (held %s)',
  async (held) => {
    const vfs = held ? new HeldRAM() : new BatchedRAM()
    vfs.store.dirs.add('/d')
    const names = Array.from(
      { length: 12 },
      (_, i) => `f${String(i).padStart(2, '0')}${i % 3 === 2 ? '.bin' : ''}`,
    )
    for (const name of names) vfs.store.files.set(`/d/${name}`, ENC.encode('x\n'))
    const ws = new Workspace(
      { '/r': [vfs, MountMode.READ, { '@all': new Limit({ exclude: ['*.bin'] }) }] },
      held ? {} : { cache: {} },
    )
    open.push(ws)
    const out = DEC.decode((await ws.shell('grep -rc x /r/d')).stdout)
    const fetched = [...vfs.reads, ...vfs.batches.flat()]
    const named = DEC.decode((await ws.shell('grep -c x /r/d/f02.bin')).stdout)
    const kept = names.filter((name) => !name.endsWith('.bin')).map((name) => `/r/d/${name}`)
    expect(kept).toHaveLength(8)
    expect(out.split(':1\n').length - 1).toBe(kept.length)
    expect(out).not.toContain('.bin')
    expect([...fetched].sort()).toEqual(kept)
    expect(named).toBe('1\n')
  },
)

// Twin of test_a_walk_back_in_a_parent_directory_reads_each_file_once: b/
// sorts between a and c, so the walk reads a, then b/'s files, then comes
// back for c and its neighbours; the batch sent before the mount was known to
// hold its data held nothing, and each file is read once.
it('reads each file once on a walk back in a parent directory', async () => {
  const vfs = new HeldRAM()
  vfs.store.dirs.add('/d')
  vfs.store.dirs.add('/d/b')
  for (const name of ['a', 'a2', 'c', 'c2', 'c3'])
    vfs.store.files.set(`/d/${name}`, ENC.encode('x\n'))
  for (let i = 0; i < 6; i++) vfs.store.files.set(`/d/b/f${String(i)}`, ENC.encode('x\n'))
  const ws = new Workspace({ '/r': vfs })
  open.push(ws)
  const out = DEC.decode((await ws.shell('grep -rc x /r/d')).stdout)
  expect(out.split(':1\n').length - 1).toBe(11)
  const read = [...vfs.reads, ...vfs.batches.flat()]
  expect(new Set(read).size).toBe(read.length)
  expect(read).toHaveLength(11)
})

// Twin of test_a_walk_below_a_subtree_answer_reads_ahead_into_the_next_directory:
// the mount answers the walk's subtree in one read, so its files are one run in
// the order the walk reads them: a batch runs on from a/ into b/ and c/, and
// the first file of b/ and of c/ is warmed with the files before it instead of
// each directory starting over with a read of its own, which on a remote store
// is a round trip a directory.
it('reads ahead into the next directory below a subtree answer', async () => {
  const vfs = new BatchedRAM()
  for (const dir of ['/d', '/d/a', '/d/b', '/d/c']) vfs.store.dirs.add(dir)
  const names = ['a', 'b', 'c'].flatMap((d) => [0, 1, 2, 3].map((i) => `/d/${d}/f${String(i)}`))
  for (const name of names) vfs.store.files.set(name, ENC.encode('x\n'))
  const ws = new Workspace({ '/r': vfs }, { cache: {} })
  open.push(ws)
  const out = DEC.decode((await ws.shell('grep -rc x /r/d')).stdout)
  expect(out.split(':1\n').length - 1).toBe(12)
  const at = (from: number, to?: number): string[] => names.slice(from, to).map((n) => `/r${n}`)
  expect(vfs.reads).toEqual([])
  expect(vfs.batches).toEqual([at(0, 8), at(8)])
})

// A remote mount that reads sixteen of its files at once.
class WideRAM extends BatchedRAM {
  override readonly concurrentReads: number = 16
}

// Twin of test_a_glob_read_warms_as_many_as_its_mount_reads_at_once:
// READ_AHEAD files go before the mount has said how many it reads at once;
// every batch after takes the mount's concurrentReads.
it('warms as many as its mount reads at once', async () => {
  const vfs = new WideRAM()
  const names = Array.from({ length: 40 }, (_, i) => `/f${String(i).padStart(2, '0')}`)
  for (const name of names) vfs.store.files.set(name, ENC.encode('x\n'))
  const ws = new Workspace({ '/r': vfs }, { cache: {} })
  open.push(ws)
  const out = await ws.shell('cat /r/f*')
  expect(DEC.decode(out.stdout)).toBe('x\n'.repeat(40))
  const warmed = names.slice(1).map((name) => `/r${name}`)
  expect(vfs.reads).toEqual(['/r/f00'])
  expect(vfs.batches).toEqual([warmed.slice(0, 8), warmed.slice(8, 24), warmed.slice(24)])
})

// Twin of test_a_read_passing_a_report_is_left_to_the_dispatcher: the read of
// b lands on a batch that holds it, but it passes a report, which only the
// dispatcher stamps, so the dispatcher reads b; c, read without one, is
// answered from the batch.
it('leaves a read passing a report to the dispatcher', async () => {
  const changes = new RecentChanges(new ManualClock(), 1)
  const reads: [string, OpReport | undefined][] = []
  const inner: DispatchFn = (name, p, _args, kwargs = {}, report) => {
    if (name === 'batch_read') {
      const held = new Map<string, HeldFile>()
      if (kwargs.hold === true) {
        for (const spec of [p, ...(kwargs.paths as PathSpec[])]) {
          held.set(spec.virtual, { followed: spec.virtual, data: ENC.encode('held') })
        }
      }
      const batch = new ReadBatch({ holds: true, held, changes, count: changes.count })
      return Promise.resolve([batch, new IOResult()])
    }
    report?.served()
    reads.push([p.virtual, report])
    return Promise.resolve([ENC.encode('read'), new IOResult()])
  }
  const [a, b, c] = ['a', 'b', 'c'].map((name) => at(`/r/${name}`)) as [
    PathSpec,
    PathSpec,
    PathSpec,
  ]
  const ahead = new ReadAhead(inner, [a, b, c])
  const report = new OpReport()
  const text = async (answer: Promise<[unknown, IOResult]>): Promise<string> =>
    DEC.decode((await answer)[0] as Uint8Array)
  expect(await text(ahead.dispatch('read', a))).toBe('read')
  expect(await text(ahead.dispatch('read', b, [], {}, report))).toBe('read')
  expect(await text(ahead.dispatch('read', c))).toBe('held')
  expect(reads).toEqual([
    ['/r/a', undefined],
    ['/r/b', report],
  ])
  expect(report.completed).toBe(true)
})

it.each(['unsized', 'known_tail', 'outlier'])(
  'learns unsized files in one walk (%s)',
  async (sizes) => {
    const changes = new RecentChanges(new ManualClock(), 1)
    const rows = new Map<string, FileStat>()
    const files = new Map<string, Uint8Array>()
    const batches: string[][] = []
    for (let i = 0; i < 100; i++) {
      const key = `f${String(i).padStart(3, '0')}`
      let size = 20_000
      if (sizes === 'outlier') size = i === 3 ? READ_AHEAD_BYTES - 7 : 1
      const known = sizes === 'known_tail' && i >= 8
      files.set(`/r/${key}`, new Uint8Array(known ? 1 : size))
      rows.set(key, stat({ name: key, size: known ? 1 : null }))
    }
    const inner: DispatchFn = (name, p, _args, kwargs = {}) => {
      if (name === 'read_tree') return Promise.resolve([rows, new IOResult()])
      expect(name).toBe('batch_read')
      expect(kwargs.hold).toBe(true)
      const paths = [p, ...(kwargs.paths as PathSpec[])].map((path) => path.virtual)
      batches.push(paths)
      const held = new Map<string, HeldFile>()
      let bytes = 0
      for (const path of paths) {
        const data = files.get(path)
        if (data === undefined) throw new Error(path)
        bytes += data.byteLength
        held.set(path, { followed: path, data })
      }
      expect(bytes).toBeLessThanOrEqual(READ_AHEAD_BYTES)
      const batch = new ReadBatch({ holds: true, held, changes, count: changes.count })
      return Promise.resolve([batch, new IOResult()])
    }
    const ahead = new ReadAhead(inner, [])
    ahead.readsEvery()
    await ahead.dispatch('read_tree', at('/r'))
    for (const [name, body] of files) {
      expect((await ahead.dispatch('read', at(name)))[0]).toBe(body)
    }
    expect(batches.flat()).toEqual([...files.keys()])
    const widths = batches.map((batch) => batch.length)
    if (sizes === 'known_tail') expect(widths).toEqual([8, 64, 28])
    else if (sizes === 'unsized') expect(widths).toEqual([8, 52, 40])
    else {
      expect(Math.min(...widths.slice(0, -1))).toBeGreaterThanOrEqual(8)
      expect(widths).toHaveLength(3)
    }
  },
)

// What a walk's subtree answers hold is bounded however large the tree: past
// WALK_ROWS, those the reads have moved into go, oldest first, and one no read
// has reached stays for a command that reads only after its walk (tar).
it('drops a subtree answer past WALK_ROWS once the reads move into it', async () => {
  const changes = new RecentChanges(new ManualClock(), 1)
  const sizes = new Map([
    ['/r/a', WALK_ROWS + 1],
    ['/r/b', 1],
    ['/r/c', 1],
  ])
  const row = new FileStat({ name: 'f', type: FileType.FILE, size: 1 })
  const inner: DispatchFn = (name, p) => {
    if (name === 'read_tree') {
      const rows = new Map(
        Array.from(
          { length: sizes.get(p.virtual) ?? 0 },
          (_, i) => [`f${String(i)}`, row] as const,
        ),
      )
      return Promise.resolve([rows, new IOResult()])
    }
    if (name === 'batch_read')
      return Promise.resolve([
        new ReadBatch({ holds: false, held: new Map(), changes, count: changes.count }),
        new IOResult(),
      ])
    return Promise.resolve([ENC.encode('read'), new IOResult()])
  }
  const ahead = new ReadAhead(inner, [])
  const roots = (): string[] =>
    (ahead as unknown as { trees: { root: string }[] }).trees.map((tree) => tree.root)
  for (const root of ['/r/a', '/r/b']) await ahead.dispatch('read_tree', at(root))
  expect(roots()).toEqual(['/r/a', '/r/b'])
  await ahead.dispatch('read', at('/r/a/f0'))
  await ahead.dispatch('read_tree', at('/r/c'))
  expect(roots()).toEqual(['/r/b', '/r/c'])
})

// Twin of test_files_named_after_a_walk_are_read_ahead_across_its_folders: a
// copy names its files once its walk is done, so they go out together beside
// the first whatever folder lists them, sized as their listing sized them, and
// a file it does not name is never fetched.
it('reads files named after a walk ahead across its folders', async () => {
  const changes = new RecentChanges(new ManualClock(), 1)
  const batches: [string[], ReadonlyMap<string, FileStat>][] = []
  const inner: DispatchFn = (name, p, _args, options) => {
    if (name === 'read_tree') {
      const rows = ['kept', 'left'].map(
        (key) => [key, new FileStat({ name: key, type: FileType.FILE, size: 2 })] as const,
      )
      return Promise.resolve([new Map(rows), new IOResult()])
    }
    if (name === 'batch_read') {
      const paths = [p, ...(options?.paths as PathSpec[])].map((path) => path.virtual)
      batches.push([paths, options?.stats as ReadonlyMap<string, FileStat>])
      const held = new Map(
        paths.map((path) => [path, { path, data: ENC.encode(path) } as unknown as HeldFile]),
      )
      return Promise.resolve([
        new ReadBatch({ holds: true, held, changes, count: changes.count }),
        new IOResult(),
      ])
    }
    expect([name, p.virtual]).toEqual(['read', '/r/d0/kept'])
    return Promise.resolve([ENC.encode(p.virtual), new IOResult()])
  }
  const ahead = new ReadAhead(inner, [])
  const folders = Array.from({ length: 6 }, (_, i) => `/r/d${String(i)}`)
  for (const folder of folders) await ahead.dispatch('read_tree', at(folder), [], { level: true })
  const files = folders.map((folder) => `${folder}/kept`)
  ahead.readsFiles(files.map((file) => at(file)))
  for (const file of files) {
    const [data] = await ahead.dispatch('read', at(file))
    expect(DEC.decode(data as Uint8Array)).toBe(file)
  }
  expect(batches.map(([names]) => names)).toEqual([files.slice(1)])
  expect([...(batches[0]?.[1] ?? [])].map(([name, row]) => [name, row.size])).toEqual(
    files.slice(1).map((name) => [name, 2]),
  )
})

// Twin of test_a_filtered_walk_tests_each_file_it_passes_over_once: a walk
// that reads none of its listed files scans past them once.
it('tests each file a filtered walk passes over once', async () => {
  const row = new FileStat({ name: 'f', type: FileType.FILE, size: 1 })
  const names = Array.from({ length: 100 }, (_, i) => `f${String(i).padStart(3, '0')}`)
  const inner: DispatchFn = (name) =>
    Promise.resolve(
      name === 'read_tree'
        ? [new Map(names.map((key) => [key, row] as const)), new IOResult()]
        : [ENC.encode('read'), new IOResult()],
    )
  const tested: string[] = []
  const ahead = new ReadAhead(inner, [])
  await ahead.dispatch('read_tree', at('/r/a'))
  ahead.readsEvery((name) => {
    tested.push(name)
    return false
  })
  for (const name of names) await ahead.dispatch('read', at(`/r/a/${name}`))
  expect(tested).toHaveLength(100)
})

// The walk keeps an answer that came past its limit, so the read-ahead batches
// the files below it too.
it('holds a subtree answer past the limit it was asked with', async () => {
  const row = new FileStat({ name: 'f', type: FileType.FILE, size: 1 })
  const inner: DispatchFn = () =>
    Promise.resolve([
      new Map(Array.from({ length: 3 }, (_, i) => [`f${String(i)}`, row] as const)),
      new IOResult(),
    ])
  const ahead = new ReadAhead(inner, [])
  await ahead.dispatch('read_tree', at('/r/a'), [], { limit: 2 })
  await ahead.dispatch('read_tree', at('/r/b'), [], { limit: 3 })
  await ahead.dispatch('read_tree', at('/r/c'))
  const roots = (ahead as unknown as { trees: { root: string }[] }).trees.map((tree) => tree.root)
  expect(roots).toEqual(['/r/a', '/r/b', '/r/c'])
})

// A batch sizes the files ahead of a read by their stats, so a command naming
// many operands holds the stats of those it has yet to read.
it("drops an operand's stat once its read begins", async () => {
  const changes = new RecentChanges(new ManualClock(), 1)
  const inner: DispatchFn = (name, p) => {
    if (name === 'stat')
      return Promise.resolve([
        new FileStat({ name: p.virtual, type: FileType.FILE, size: 1 }),
        new IOResult(),
      ])
    if (name === 'batch_read')
      return Promise.resolve([
        new ReadBatch({ holds: false, held: new Map(), changes, count: changes.count }),
        new IOResult(),
      ])
    return Promise.resolve([ENC.encode('read'), new IOResult()])
  }
  const [a, b] = [at('/r/a'), at('/r/b')]
  const ahead = new ReadAhead(inner, [a, b])
  const stats = (): string[] => [
    ...(ahead as unknown as { stats: Map<string, FileStat> }).stats.keys(),
  ]
  for (const p of [a, b]) await ahead.dispatch('stat', p)
  await ahead.dispatch('read', a)
  expect(stats()).toEqual(['/r/b'])
  await ahead.dispatch('read', b)
  expect(stats()).toEqual([])
})

// A RAM mount noting each folder its tree read is asked for. Twin of
// Python's TreeRAM.
class TreeRAM extends RAMVFS {
  readonly trees: string[] = []

  override readTree(path: PathSpec): Promise<Map<string, FileStat> | null> {
    this.trees.push(path.virtual)
    return super.readTree(path)
  }
}

it('reads no tree a mount sits under on a walk across mounts', async () => {
  const vfs = new TreeRAM()
  for (const dir of ['/d', '/d/sub', '/e']) vfs.store.dirs.add(dir)
  vfs.store.files.set('/d/x', new Uint8Array())
  vfs.store.files.set('/e/y', new Uint8Array())
  const nested = new RAMVFS()
  nested.store.files.set('/z', new Uint8Array())
  const ws = new Workspace({ '/r': vfs, '/r/d/sub': nested })
  open.push(ws)
  const out = await ws.shell('ls -R /r')
  expect(DEC.decode(out.stdout)).toBe('/r:\nd\ne\n\n/r/d:\nsub\nx\n\n/r/d/sub:\nz\n\n/r/e:\ny\n')
  expect(vfs.trees).toEqual(['/r/e'])
})

// A remote mount that records its listings and stats, counting how many run at
// once; a listing yields a turn, so one too many is counted, then waits for a
// sibling's to arrive, a bounded number of turns so listings made one at a
// time still finish.
class ListedRAM extends TreeRAM {
  override readonly concurrentReads: number = 2
  override readonly indexTtl: number = 600
  override readonly local: boolean = false
  override readonly soleWriter: boolean = false
  readonly listed: string[] = []
  readonly statted: string[] = []
  private inFlight = 0
  peak = 0

  override async readdir(path: PathSpec): Promise<FileStat[]> {
    this.listed.push(path.virtual.replace(/\/$/, ''))
    this.inFlight += 1
    this.peak = Math.max(this.peak, this.inFlight)
    try {
      for (let turn = 0; turn < 200; turn++) {
        await new Promise<void>((resolve) => setImmediate(resolve))
        if (this.inFlight >= this.concurrentReads) break
      }
      return await super.readdir(path)
    } finally {
      this.inFlight -= 1
    }
  }

  override stat(path: PathSpec): Promise<FileStat> {
    this.statted.push(path.virtual)
    return super.stat(path)
  }
}

it('bounds concurrent listings and keeps output order on a nested glob', async () => {
  const vfs = new ListedRAM()
  const agents = ['a', 'b', 'c']
  const automations = ['x', 'y']
  const listed = ['/m']
  const stats: string[] = []
  let stdout = ''
  for (const agent of agents) {
    listed.push(`/m/${agent}/automations`)
    for (const automation of automations) {
      const parent = `/${agent}/automations/${automation}`
      stats.push(`/m${parent}/config.json`)
      const line = `"${agent}/${automation}"\n`
      stdout += line
      for (const dir of [`/${agent}`, `/${agent}/automations`, parent]) vfs.store.dirs.add(dir)
      vfs.store.files.set(`${parent}/config.json`, ENC.encode(line))
    }
  }

  const ws = new Workspace({ '/m': [vfs, MountMode.READ] })
  open.push(ws)
  const out = await ws.shell('cat /m/*/automations/*/config.json')
  expect(DEC.decode(out.stdout)).toBe(stdout)
  expect(out.exitCode).toBe(0)
  expect(vfs.listed.sort()).toEqual(listed.sort())
  expect(vfs.statted.sort()).toEqual(stats.sort())
  expect(vfs.peak).toBe(2)
})

it('lists siblings in bounded groups for depth-limited find', async () => {
  const vfs = new ListedRAM()
  const names = ['/0', '/1', '/2', '/3', '/4']
  const expected = ['/m']
  for (const name of names) {
    for (const dir of [name, name + '/d', name + '/d/deeper']) vfs.store.dirs.add(dir)
    expected.push('/m' + name, '/m' + name + '/d')
  }
  const ws = new Workspace({ '/m': [vfs, MountMode.READ] })
  open.push(ws)
  const out = await ws.shell('find /m -maxdepth 2 -type d')
  expect(DEC.decode(out.stdout)).toBe(expected.join('\n') + '\n')
  expect(out.exitCode).toBe(0)
  expect(vfs.listed.sort()).toEqual(['/m', ...names.map((name) => '/m' + name)])
  expect(vfs.statted).toEqual(['/m'])
  expect(vfs.trees).toEqual([])
  expect(vfs.peak).toBe(2)
})

it('keeps only the window it is in', async () => {
  const inner: DispatchFn = (_name, path) =>
    Promise.resolve([
      new FileStat({ name: path.virtual, type: FileType.FILE, size: 1 }),
      new IOResult(),
    ])
  const ahead = new ReadAhead(inner, [at('/r/list')])
  const held = ahead as unknown as {
    next: { names: string[] }
    operands: { names: string[] }
    stats: Map<string, FileStat>
    specs: Map<string, PathSpec>
  }
  for (const start of [0, 4, 8]) {
    const window = [0, 1, 2, 3].map((i) => at(`/r/f${String(start + i)}`))
    const names = window.map((path) => path.virtual)
    ahead.readsWindow(window)
    for (const path of window) await ahead.dispatch('stat', path)
    ahead.answered(names.slice(0, 2))
    expect(held.next.names).toEqual(names.slice(2))
    expect([...held.stats.keys()]).toEqual(names.slice(2))
    expect([...held.specs.keys()]).toEqual(['/r/list'])
    expect(held.operands.names).toEqual(['/r/list'])
  }
})
