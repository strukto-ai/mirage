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

import { currentCaller } from '../../context/session_context.ts'
import { describe, expect, it, vi } from 'vitest'
import { setCurrentSession } from '../../context/session_context.ts'
import { MountEntry } from '../mount/mount.ts'
import { Mount } from '../mount/spec.ts'
import { render } from '../../test-utils.ts'
import type { IndexCacheStore } from '../../cache/index/store.ts'
import { CommandAnswers } from '../../core/api/responses.ts'
import { commandScope } from '../../cache/index/scope.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import type { Policy } from '../../policy/base.ts'
import { followedDay } from '../../core/time_range.ts'
import { sliceWindow } from '../../utils/ranges.ts'
import { publishRead } from '../../cache/context.ts'
import { FileStat, FileType, MountMode, PathSpec, ReadPolicy } from '../../types.ts'
import { Workspace } from '../workspace/workspace.ts'
import { StandInRAM } from '../../../tests/workspace/fixtures/dispatched.ts'

const ENC = new TextEncoder()

const DEC = new TextDecoder()

describe('a cold read keeps its bytes for the next reader', () => {
  // A caching mount whose reads answer BODY, one tally per fetch. The
  // counted read replaces the mount's plain read, or with `filetype`
  // renders only that extension; with `race` the first fetch is overtaken
  // by a write. Mirrors Python's tests/workspace/dispatcher/test_dispatcher.py.
  function counted(
    race = false,
    filetype: string | null = null,
  ): { ws: Workspace; fetched: string[] } {
    const fetched: string[] = []
    const vfs = new RAMVFS()
    Object.assign(vfs, { cachesReads: true })
    const ws = new Workspace({ '/data': vfs }, { cache: {}, mode: MountMode.WRITE })
    const read = async (
      path: PathSpec,
      _index?: IndexCacheStore,
      offset = 0,
      size: number | null = null,
    ): Promise<Uint8Array> => {
      fetched.push(path.virtual)
      if (race && fetched.length === 1) await ws.vfs.write('/data/f.count', 'NEWER')
      return sliceWindow(ENC.encode('BODY'), offset, size)
    }
    if (filetype === null) Object.assign(vfs, { readsRanges: false, read })
    else render(vfs, filetype, read)
    return { ws, fetched }
  }

  it('serves the ranges of an unranged read from one kept read', async () => {
    // A read op with no remote range would fetch the whole file and slice
    // it for every range, so the first range keeps the file and the rest,
    // and the whole read, are served from it.
    const { ws, fetched } = counted()
    await ws.vfs.write('/data/f.count', 'STORED')
    await ws.cache.remove('/data/f.count')
    expect(DEC.decode(await ws.vfs.read('/data/f.count', { offset: 0, size: 2 }))).toBe('BO')
    expect(DEC.decode(await ws.vfs.read('/data/f.count', { offset: 2, size: 2 }))).toBe('DY')
    expect(DEC.decode(await ws.vfs.read('/data/f.count', { offset: 0, size: 0 }))).toBe('')
    expect(DEC.decode(await ws.vfs.read('/data/f.count'))).toBe('BODY')
    expect(fetched).toEqual(['/data/f.count'])
  })

  it('keeps what a command reads from a raw read', async () => {
    // The stored bytes are what the cache holds under the path, so the cat
    // after a raw read is served warm.
    const { ws, fetched } = counted(false, '.count')
    await ws.vfs.write('/data/f.count', 'STORED')
    expect(DEC.decode(await ws.vfs.read('/data/f.count', { raw: true }))).toBe('STORED')
    expect(await ws.cache.get('/data/f.count')).toEqual(ENC.encode('STORED'))
    expect(DEC.decode((await ws.shell('cat /data/f.count')).stdout)).toBe('STORED')
    expect(fetched).toEqual([])
  })

  it('neither serves nor keeps the cache on a direct read', async () => {
    // A follow's poll asks for what the backend holds now: the warm copy is
    // not served, and the read leaves the cache as it found it.
    const { ws, fetched } = counted()
    await ws.cache.set('/data/f.count', ENC.encode('WARM'))
    const read = async (kwargs: Record<string, unknown>): Promise<string> => {
      const data = await ws.dispatch('read', '/data/f.count', [], { ...kwargs, direct: true })
      return DEC.decode(data as Uint8Array)
    }
    expect([await read({}), await read({ offset: 1, size: 2 })]).toEqual(['BODY', 'OD'])
    expect(fetched).toEqual(['/data/f.count', '/data/f.count'])
    expect(await ws.cache.get('/data/f.count')).toEqual(ENC.encode('WARM'))
    await ws.cache.remove('/data/f.count')
    await ws.dispatch('read', '/data/f.count', [], { direct: true })
    expect(await ws.cache.exists('/data/f.count')).toBe(false)
  })

  it.each([
    ['an idle', (): Promise<{ ts: string }[]> => Promise.resolve([])],
    ['a stalled', (): Promise<{ ts: string }[]> => new Promise(() => undefined)],
  ])('closes %s follow through the mount', async (_kind, answer) => {
    // A follow past its day waits to be closed, idle or on an ask the
    // backend never answers; that close has to reach it through the mount's
    // wrappers while a pull waits, or the follow holds the mount forever.
    // Mirrors python's test_a_waiting_follow_closes_through_the_mount.
    let asked = (): void => undefined
    const polled = new Promise<void>((resolve) => {
      asked = resolve
    })
    class FollowedRAM extends RAMVFS {
      override follow(): Promise<AsyncIterable<Uint8Array> | null> {
        return Promise.resolve(
          followedDay([{ ts: '1' }], 1, 0, 0.001, () => {
            asked()
            return answer()
          }),
        )
      }
    }
    const ws = new Workspace({ '/m': new FollowedRAM() }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/m/day', '{"ts":"1"}\n')
      const stream = (await ws.dispatch(
        'follow',
        '/m/day',
        [1, 0.001],
      )) as AsyncIterable<Uint8Array>
      const lines = stream[Symbol.asyncIterator]()
      expect(DEC.decode((await lines.next()).value as Uint8Array)).toBe('{"ts":"1"}\n')
      const idle = lines.next()
      await polled
      const closed = await Promise.race([
        lines.return?.().then(() => 'closed'),
        new Promise((resolve) => {
          setTimeout(() => {
            resolve('stuck')
          }, 500)
        }),
      ])
      expect(closed).toBe('closed')
      expect((await idle).done).toBe(true)
    } finally {
      await ws.close()
    }
  })

  it('polls a follow past what its command was answered', async () => {
    // Its polls come as its lines are pulled, after the call and after its
    // command's scope: each still asks the service live.
    const answers = new CommandAnswers()
    answers.govern({ policy: ReadPolicy.BOUNDED, ttl: 600 })
    let asked = 0
    const after = async (): Promise<{ ts: string }[]> => {
      const send = (): Promise<unknown> => {
        asked += 1
        return Promise.resolve(JSON.stringify([{ ts: String(asked) }]))
      }
      return (await answers.ask(['day'], send)) as { ts: string }[]
    }
    class FollowedRAM extends RAMVFS {
      override follow(): Promise<AsyncIterable<Uint8Array> | null> {
        return Promise.resolve(followedDay([{ ts: '1' }], 1, Infinity, 0.001, after))
      }
    }
    const ws = new Workspace({ '/m': new FollowedRAM() }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/m/day', '{"ts":"1"}\n')
      const pulled: string[] = []
      const pull = async (from: AsyncIterator<Uint8Array>): Promise<void> => {
        pulled.push(DEC.decode((await from.next()).value as Uint8Array))
      }
      const { lines } = await commandScope(async () => {
        expect([await after(), await after()]).toEqual([[{ ts: '1' }], [{ ts: '1' }]])
        const stream = await ws.dispatch('follow', '/m/day', [1, 0.001])
        const from = (stream as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]()
        await pull(from)
        await pull(from)
        return { lines: from }
      })
      await pull(lines)
      await lines.return?.()
      expect(pulled).toEqual(['1', '2', '3'].map((ts) => `{"ts":"${ts}"}\n`))
    } finally {
      await ws.close()
    }
  })

  it('asks past a stale listing on a fresh stat', async () => {
    // The index holds a listing up to its TTL old: `wc -c` and `cmp -s` take
    // the size from a stat that asks the backend now. Mirrors python's
    // test_a_fresh_stat_asks_past_a_stale_listing.
    const ws = new Workspace({ '/m': new RAMVFS() }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/m/f', 'grown\n')
      await ws
        .mount('/m')
        .index.setDir(
          '/m',
          [['f', new FileStat({ name: 'f', type: FileType.FILE, size: 3 })]],
          new Date(Date.now() + 3_600_000),
        )
      const listed = (await ws.dispatch('stat', '/m/f')) as FileStat
      const now = (await ws.dispatch('stat', '/m/f', [], { fresh: true })) as FileStat
      expect([listed.size, now.size]).toEqual([3, 6])
      expect(DEC.decode((await ws.shell('wc -c /m/f')).stdout)).toBe('6 /m/f\n')
    } finally {
      await ws.close()
    }
  })

  /** RAM with an index, as a service has, that notes each stat it is asked, true for one asked live. */
  class AskedRAM extends RAMVFS {
    override readonly indexTtl: number = 600
    readonly asked: boolean[] = []

    override stat(...args: Parameters<RAMVFS['stat']>): Promise<FileStat> {
      this.asked.push(currentCaller().listingRead?.direct === true)
      return super.stat(...args)
    }
  }

  it.each([
    [{}, false],
    [{ fresh: true }, true],
    // A seek checks the answer again as it reads.
    [{ fresh: true, reuse_probe: true }, false],
  ])('asks live for a stat with %j: %s', async (options, live) => {
    const vfs = new AskedRAM()
    const ws = new Workspace({ '/m': vfs }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/m/f', 'data\n')
      vfs.asked.length = 0
      await commandScope(() => ws.dispatch('stat', '/m/f', [], options))
      expect(vfs.asked).toEqual([live])
    } finally {
      await ws.close()
    }
  })

  it("takes a size from a listing the size check's own command fetched", async () => {
    const vfs = new AskedRAM()
    const ws = new Workspace({ '/m': vfs }, { mode: MountMode.WRITE })
    const check = { fresh: true, reuse_listing: true }
    try {
      await ws.vfs.write('/m/f', 'data\n')
      await commandScope(async () => {
        await ws.dispatch('readdir', '/m')
        vfs.asked.length = 0
        const row = (await ws.dispatch('stat', '/m/f', [], check)) as FileStat
        expect([row.size, vfs.asked]).toEqual([5, []])
        await ws.dispatch('stat', '/m/f', [], { fresh: true })
        expect(vfs.asked).toEqual([true])
      })
      await commandScope(() => ws.dispatch('stat', '/m/f', [], check))
      expect(vfs.asked).toEqual([true, true])
    } finally {
      await ws.close()
    }
  })

  it.each([
    ['/data/f.txt', false],
    ['/data/f.count', true],
  ])('fetches only the requested range of %s', async (path, raw) => {
    const { ws } = counted(false, '.count')
    await ws.vfs.write(path, '0123456789')
    await ws.cache.remove(path)
    expect(DEC.decode(await ws.vfs.read(path, { offset: 2, size: 3, raw }))).toBe('234')
    expect(ws.records.at(-1)?.bytes).toBe(3)
    expect(await ws.cache.exists(path)).toBe(false)
  })

  it('keeps nothing when a write races the fetch', async () => {
    // The write lands after the fetch began, so the bytes it read may be
    // older than the file; keeping them would serve the old file. The
    // write keeps its own bytes, which the next read is served.
    const { ws, fetched } = counted(true)
    await ws.vfs.write('/data/f.count', 'STORED')
    await ws.cache.remove('/data/f.count')
    await ws.vfs.read('/data/f.count')
    expect(DEC.decode(await ws.vfs.read('/data/f.count'))).toBe('NEWER')
    expect(fetched).toHaveLength(1)
  })

  it.each([
    ['whole', {}, 'RENDER'],
    ['ranged', { offset: 0, size: 2 }, 'RE'],
  ])(
    'keeps nothing from a renderer registered after the probe (%s)',
    async (_name, window, rendered) => {
      // The fill is chosen after the probe, but the op is resolved only once
      // the mount is ready; a renderer landing in between runs, and its
      // rendering must not become what cat reads, which is the counted read's
      // stored bytes. A ranged read on a store with no native range fills the
      // whole file too.
      const { ws } = counted()
      await ws.vfs.write('/data/f.count', 'STORED')
      await ws.cache.remove('/data/f.count')
      const mount = ws.mount('/data')
      const probe = ws.cache.getVersioned.bind(ws.cache)
      const ready = mount.ensureReady.bind(mount)
      let probed = false
      Object.assign(ws.cache, {
        getVersioned: async (path: string) => {
          probed = true
          return probe(path)
        },
      })
      Object.assign(mount, {
        ensureReady: async () => {
          if (probed && !('.count' in mount.vfs.renderers)) {
            render(mount.vfs, '.count', () => Promise.resolve(ENC.encode('RENDER')))
          }
          await ready()
        },
      })
      expect(DEC.decode(await ws.vfs.read('/data/f.count', window))).toBe(rendered)
      expect(await ws.cache.exists('/data/f.count')).toBe(false)
      expect(DEC.decode((await ws.shell('cat /data/f.count')).stdout)).toBe('BODY')
    },
  )

  it('hands a ranged render to the renderer as its range', async () => {
    // A render is never kept, so filling the whole file for a range would
    // only render more than the read asked for.
    const { ws } = counted()
    const mount = ws.mount('/data')
    const windows: [unknown, unknown][] = []
    render(mount.vfs, '.count', (_path, _index, offset, size) => {
      windows.push([offset, size])
      return Promise.resolve(ENC.encode('RE'))
    })
    await ws.vfs.write('/data/f.count', 'STORED')
    expect(DEC.decode(await ws.vfs.read('/data/f.count', { offset: 0, size: 2 }))).toBe('RE')
    expect(windows).toEqual([[0, 2]])
  })

  it('neither keeps a render nor serves one to a command', async () => {
    // The file cache holds what commands read under the path alone, so a
    // kept render would be what cat prints, and a kept cat what the
    // renderer read returns.
    const { ws, fetched } = counted(false, '.count')
    await ws.vfs.write('/data/f.count', 'STORED')
    await ws.cache.remove('/data/f.count')
    expect(DEC.decode(await ws.vfs.read('/data/f.count'))).toBe('BODY')
    expect(await ws.cache.exists('/data/f.count')).toBe(false)
    expect(DEC.decode((await ws.shell('cat /data/f.count')).stdout)).toBe('STORED')
    expect(DEC.decode(await ws.vfs.read('/data/f.count', { offset: 0, size: 2 }))).toBe('BO')
    expect(DEC.decode(await ws.vfs.read('/data/f.count'))).toBe('BODY')
    expect(fetched).toEqual(['/data/f.count', '/data/f.count', '/data/f.count'])
  })
})

function standIns(): [StandInRAM, Workspace] {
  const vfs = new StandInRAM()
  vfs.store.dirs.add('/')
  vfs.store.files.set('/cold', ENC.encode('a\n'))
  vfs.store.files.set('/warm', ENC.encode('b\n'))
  return [vfs, new Workspace({ '/m': vfs }, { cache: {} })]
}

describe('the cache stage', () => {
  it('has a stand-in give way to the read for a cached file', async () => {
    // A call standing in for a read answers null for a file the read cache
    // holds, so ws.vfs reads it and is served the cached copy.
    const [vfs, ws] = standIns()
    try {
      await ws.vfs.read('/m/warm')
      for (const [name, args] of [
        ['first_lines', [1]],
        ['line_count', []],
      ] as [string, unknown[]][]) {
        const [cold] = await ws.vfs.dispatch(name, '/m/cold', args)
        const [warm] = await ws.vfs.dispatch(name, '/m/warm', args)
        expect(cold).not.toBeNull()
        expect(warm).toBeNull()
      }
      expect(vfs.asked).toEqual(['first_lines', 'line_count'])
    } finally {
      await ws.close()
    }
  })

  it('answers a warm read with whether a copy is held', async () => {
    // Presence only: a held copy is never fetched to answer, since every
    // caller then reads the file anyway (wc -c, grep's narrowing).
    const [vfs, ws] = standIns()
    try {
      await ws.vfs.read('/m/warm')
      vfs.store.files.set('/warm', ENC.encode('changed\n'))
      const reads = vi.spyOn(vfs, 'read')
      const fetched = vi.spyOn(ws.cache, 'get')
      const [cold] = await ws.vfs.dispatch('read', '/m/cold', [], { warm: true })
      const [warm] = await ws.vfs.dispatch('read', '/m/warm', [], { warm: true })
      expect(cold).toBeNull()
      expect(warm).toBe(true)
      expect(reads.mock.calls).toEqual([])
      expect(fetched.mock.calls).toEqual([])
    } finally {
      await ws.close()
    }
  })
})

describe('retained reads use the shared policy boundary', () => {
  it.each(['/data/file', '/unmounted'])(
    'checks pre and post policy at %s without fetching',
    async (path) => {
      let stage = ''
      const seen: [string, string | null][] = []
      const policy: Policy = {
        preVfs(ctx) {
          if (ctx.call.name !== 'read') return null
          seen.push(['pre', null])
          return stage === 'pre' ? { kind: 'deny', reason: 'pre sealed' } : null
        },
        postVfs(ctx) {
          if (ctx.call.name !== 'read') return null
          expect(ctx.result).toBeInstanceOf(Uint8Array)
          seen.push(['post', DEC.decode(ctx.result as Uint8Array)])
          return stage === 'post' ? { kind: 'deny', reason: 'post sealed' } : null
        },
      }
      const ws = new Workspace({ '/data': new RAMVFS() }, { policies: [policy] })
      const call = vi
        .spyOn(MountEntry.prototype, 'callKeyed')
        .mockRejectedValue(new Error('unexpected backend call'))
      try {
        for (stage of ['pre', 'post', '']) {
          seen.length = 0
          const read = ws.vfs.dispatch('read', path, [], { retained: ENC.encode('secret') })
          if (stage) await expect(read).rejects.toMatchObject({ code: 'EACCES' })
          else expect((await read)[0]).toEqual(ENC.encode('secret'))
          expect(seen).toEqual(
            stage === 'pre'
              ? [['pre', null]]
              : [
                  ['pre', null],
                  ['post', 'secret'],
                ],
          )
        }
        expect(call).not.toHaveBeenCalled()
      } finally {
        call.mockRestore()
        await ws.close()
      }
    },
  )

  it('refuses a hidden retained read before policy and restores it', async () => {
    const seen: string[] = []
    const ws = new Workspace(
      { '/data': new RAMVFS() },
      {
        policies: [
          {
            preVfs(ctx) {
              seen.push(ctx.call.name)
              return null
            },
          },
        ],
      },
    )
    const session = ws.createSession('reader', { profile: { paths: { hide: ['/data/f'] } } })
    const call = vi
      .spyOn(MountEntry.prototype, 'callKeyed')
      .mockRejectedValue(new Error('unexpected backend call'))
    try {
      await setCurrentSession(session, async () => {
        await expect(
          ws.vfs.dispatch('read', '/data/f', [], { retained: ENC.encode('secret') }),
        ).rejects.toMatchObject({ code: 'ENOENT' })
        expect(seen).toEqual([])
        await ws.setSessionProfile('reader', {})
        expect(
          (await ws.vfs.dispatch('read', '/data/f', [], { retained: ENC.encode('secret') }))[0],
        ).toEqual(ENC.encode('secret'))
        expect(ws.vfs.records).toEqual([])
      })
      expect(call).not.toHaveBeenCalled()
    } finally {
      call.mockRestore()
      await ws.close()
    }
  })

  it.each([
    ['read', null],
    ['read', 'secret'],
    ['write', ENC.encode('secret')],
  ])('rejects invalid retained arguments for %s', async (op, retained) => {
    const ws = new Workspace({ '/': new RAMVFS() })
    try {
      await expect(ws.vfs.dispatch(op, '/file', [], { retained })).rejects.toThrow(
        'retained is only valid',
      )
    } finally {
      await ws.close()
    }
  })
})

it.each(['/data/file', '/unmounted'])(
  'checks retained stat policy at %s without backend calls',
  async (path) => {
    let stage = ''
    const seen: string[] = []
    const row = new FileStat({ name: 'file', type: FileType.FILE, extra: { tag: 'kept' } })
    const policy: Policy = {
      preVfs(ctx) {
        if (ctx.call.name !== 'stat') return null
        seen.push('pre')
        return stage === 'pre' ? { kind: 'deny', reason: 'stat sealed' } : null
      },
      postVfs(ctx) {
        if (ctx.call.name !== 'stat') return null
        seen.push('post')
        expect(ctx.result).toEqual(row)
        return stage === 'post' ? { kind: 'deny', reason: 'stat result sealed' } : null
      },
    }
    const ws = new Workspace({ '/data': new RAMVFS() }, { policies: [policy] })
    const session = ws.createSession('reader')
    const call = vi
      .spyOn(MountEntry.prototype, 'callKeyed')
      .mockRejectedValue(new Error('retained stat reached backend'))
    try {
      await setCurrentSession(session, async () => {
        for (stage of ['pre', 'post', '']) {
          seen.length = 0
          const result = ws.vfs.dispatch('stat', path, [], { retained: row })
          if (stage) await expect(result).rejects.toMatchObject({ code: 'EACCES' })
          else expect((await result)[0]).toEqual(row)
          expect(seen).toEqual(stage === 'pre' ? ['pre'] : ['pre', 'post'])
        }
        await ws.setSessionProfile('reader', { paths: { hide: [path] } })
        seen.length = 0
        await expect(ws.vfs.dispatch('stat', path, [], { retained: row })).rejects.toMatchObject({
          code: 'ENOENT',
        })
        expect(seen).toEqual([])
        await ws.setSessionProfile('reader', {})
        expect((await ws.vfs.dispatch('stat', path, [], { retained: row }))[0]).toEqual(row)
      })
      expect(call).not.toHaveBeenCalled()
    } finally {
      call.mockRestore()
      await ws.close()
    }
  },
)

// Twin of test_a_command_reads_what_it_read_ahead_before_a_newer_copy.
it.each([
  [ReadPolicy.BOUNDED, 'v1', 'old'],
  [ReadPolicy.BOUNDED, 'v2', 'old'],
  [ReadPolicy.FRESH, 'v1', 'old'],
  [ReadPolicy.FRESH, 'v2', 'new'],
])(
  'reads what a command read ahead before a newer copy, %s at %s',
  async (policy, now, expected) => {
    const reads: string[] = []
    class Stamped extends RAMVFS {
      override readonly cachesReads = true
      override readonly readRevalidatable = true
      override stat(): Promise<FileStat> {
        return Promise.resolve(
          new FileStat({ name: 'f', type: FileType.FILE, size: 7, fingerprint: now }),
        )
      }
      override read(...args: Parameters<RAMVFS['read']>): ReturnType<RAMVFS['read']> {
        reads.push(args[0].virtual)
        return super.read(...args)
      }
    }
    const vfs = new Stamped()
    vfs.store.files.set('/f', ENC.encode('backend'))
    const ws = new Workspace(
      { '/data': new Mount(vfs, { read: { policy, ttl: 600 } }) },
      { cache: {} },
    )
    const path = PathSpec.fromStrPath('/data/f', 'f')
    try {
      const manager = ws.registry.mountFor('/data/f').cacheManager
      if (manager === null) throw new Error('the mount keeps no reads')
      await commandScope(async () => {
        const ahead = (): Promise<Uint8Array> => {
          const old = ENC.encode('old')
          publishRead('/data/f', old, 'v1')
          return Promise.resolve(old)
        }
        await manager.fill(path, ahead, undefined, { ahead: true })
        await manager.drop(true, true)
        // Another command's read, since the drop.
        await ws.cache.set('/data/f', ENC.encode('new'), { fingerprint: 'v2' })
        const served = (await ws.dispatch('read', '/data/f')) as Uint8Array
        expect(DEC.decode(served)).toBe(expected)
      })
      expect(reads).toEqual([])
      // The newer copy is there for the next command, whatever this one got.
      expect(DEC.decode((await ws.cache.get('/data/f')) ?? undefined)).toBe('new')
    } finally {
      await ws.close()
    }
  },
)
