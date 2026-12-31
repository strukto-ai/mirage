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

import type { CacheConfig, CacheType } from '@struktoai/mirage-core/cache/file/config'
import { RAMFileCacheStore } from '@struktoai/mirage-core/cache/file/ram'
import type { StagedFile, StagedLanding } from '@struktoai/mirage-core/cache/staged/types'
import { currentCaller } from '@struktoai/mirage-core/context/session_context'
import { MountMode, ReadPolicy, type ReadSpec, WritePolicy } from '@struktoai/mirage-core/types'
import { RAMVFS } from '@struktoai/mirage-core/vfs/ram/ram'
import { Mount } from '@struktoai/mirage-core/workspace/mount/spec'
import { SessionManager } from '@struktoai/mirage-core/workspace/session/manager'
import { RAMWorkspaceStateStore } from '@struktoai/mirage-core/workspace/store/ram'
import { registerFileCacheStore } from '@struktoai/mirage-core/workspace/workspace/cache'
import { WorkspaceMeta } from '@struktoai/mirage-core/workspace/workspace/meta'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { installS3Mock, type S3Mock } from '../../../tests/vfs/s3/mock.ts'
import { s3Vfs } from '../../../tests/test-utils.ts'
import { Workspace } from '../../workspace.ts'
import { HeldWrites } from '@struktoai/mirage-core/workspace/dispatcher/held_writes'
import { SerialWrites } from '@struktoai/mirage-core/workspace/dispatcher/serial_writes'

const STALE = 'changed since it was read; read it again before writing'
const ENC = new TextEncoder()
const DEC = new TextDecoder()
const SEED: Record<string, string> = { f: 'one\n', g: 'gee\n' }

async function run(ws: Workspace, line: string): Promise<[number, string, string]> {
  const r = await ws.shell(line)
  return [r.exitCode, DEC.decode(r.stdout), DEC.decode(r.stderr)]
}

interface Checks {
  unchanged: (this: unknown, files: unknown, mounts: unknown) => Promise<void>
  versionNow: (this: unknown, mount: unknown, path: unknown) => Promise<unknown>
}
const checks = HeldWrites.prototype as unknown as Checks

interface Writes {
  run: (
    this: unknown,
    call: { path: { virtual: string }; namesHeld?: boolean },
    ...rest: unknown[]
  ) => Promise<unknown>
}
const writes = SerialWrites.prototype as unknown as Writes

describe('staged writes on an S3 mount', () => {
  let mock: S3Mock
  const built: Workspace[] = []

  beforeAll(() => {
    mock = installS3Mock()
  })
  afterAll(() => {
    mock.restore()
  })
  beforeEach(() => {
    for (const b of mock.store.allBuckets()) mock.store.objects(b).clear()
    for (const [k, v] of Object.entries(SEED)) mock.store.set('b', k, ENC.encode(v))
    mock.requests.length = 0
  })
  afterEach(async () => {
    for (const ws of built.splice(0)) await ws.close()
  })

  const workspace = (cache?: CacheConfig, read?: ReadSpec): Workspace => {
    const ws = new Workspace(
      {
        '/s3': new Mount(s3Vfs(), {
          mode: MountMode.WRITE,
          write: WritePolicy.STAGED,
          ...(read === undefined ? {} : { read }),
        }),
      },
      { mode: MountMode.WRITE, ...(cache === undefined ? {} : { cache }) },
    )
    built.push(ws)
    return ws
  }
  const theirs = (key = 'f'): void => {
    mock.store.set('b', key, ENC.encode('theirs\n'))
  }
  const stored = (key: string): string | null => {
    const bytes = mock.store.get('b', key)
    return bytes === undefined ? null : DEC.decode(bytes)
  }

  it.each([
    ['bare', undefined],
    ['cache', {}],
  ] as const)('lands nothing of a write over a change since its read (%s)', async (_, cache) => {
    const ws = workspace(cache)
    expect(await run(ws, 'cat /s3/f')).toEqual([0, 'one\n', ''])
    theirs()
    expect(await run(ws, 'echo mine > /s3/f')).toEqual([1, '', `bash: line 1: /s3/f: ${STALE}\n`])
    expect(stored('f')).toBe('theirs\n')
  })

  it('keeps a whole unit from landing over one moved file', async () => {
    const ws = workspace()
    expect((await run(ws, 'cat /s3/f /s3/g'))[0]).toBe(0)
    theirs()
    const [code, , err] = await run(ws, 'echo mine | tee /s3/g /s3/new /s3/f > /dev/null')
    expect([code, err.includes(STALE)]).toEqual([1, true])
    expect([stored('f'), stored('g'), stored('new')]).toEqual(['theirs\n', 'gee\n', null])
  })

  it('overwrites a file the session never read', async () => {
    const ws = workspace()
    theirs()
    expect(await run(ws, 'echo mine > /s3/f')).toEqual([0, '', ''])
    expect(stored('f')).toBe('mine\n')
  })

  it('wants a file the session found missing still missing', async () => {
    const ws = workspace()
    expect((await run(ws, 'cat /s3/new'))[0]).toBe(1)
    theirs('new')
    const [code, , err] = await run(ws, 'echo mine > /s3/new')
    expect([code, err.includes(STALE)]).toEqual([1, true])
    expect(stored('new')).toBe('theirs\n')
  })

  it('lands the write once the file is read again', async () => {
    const ws = workspace()
    expect((await run(ws, 'cat /s3/f'))[0]).toBe(0)
    theirs()
    expect(await run(ws, 'cat /s3/f')).toEqual([0, 'theirs\n', ''])
    expect(await run(ws, 'sed -i s/theirs/mine/ /s3/f')).toEqual([0, '', ''])
    expect(stored('f')).toBe('mine\n')
  })

  it('drops the cached copy when a landing is refused', async () => {
    // The cache serves without revalidating here, so only the refusal's own
    // drop lets the next read see the newer file; the refusal keeps the
    // version it lost on, so a retry without a read is refused again.
    const ws = workspace({}, { policy: ReadPolicy.BOUNDED, ttl: 600 })
    expect(await run(ws, 'cat /s3/f')).toEqual([0, 'one\n', ''])
    theirs()
    expect(await run(ws, 'cat /s3/f')).toEqual([0, 'one\n', ''])
    expect((await run(ws, 'echo mine > /s3/f'))[0]).toBe(1)
    expect((await run(ws, 'echo mine > /s3/f'))[0]).toBe(1)
    expect(await run(ws, 'cat /s3/f')).toEqual([0, 'theirs\n', ''])
    expect(await run(ws, 'echo mine > /s3/f')).toEqual([0, '', ''])
    expect(stored('f')).toBe('mine\n')
  })

  it('lands an append after what the store has by then', async () => {
    // An append depends on no version: the bytes it adds land after what the
    // store holds when the unit ends.
    const ws = workspace()
    expect((await run(ws, 'cat /s3/f'))[0]).toBe(0)
    theirs()
    expect(await run(ws, 'echo more >> /s3/f')).toEqual([0, '', ''])
    expect(stored('f')).toBe('theirs\nmore\n')
  })

  it('lands a batchWrite call whole or not at all', async () => {
    // One call is one unit: a file that moved since the session read it fails
    // every file of the call, and none lands.
    const ws = workspace()
    expect(DEC.decode(await ws.vfs.read('/s3/f'))).toBe('one\n')
    theirs()
    const outcomes = await ws.vfs.batchWrite([
      ['/s3/g', ENC.encode('mine\n')],
      ['/s3/f', ENC.encode('mine\n')],
    ])
    expect(outcomes.map((outcome) => (outcome as { code?: string } | null)?.code)).toEqual([
      'STALE_WRITE',
      'STALE_WRITE',
    ])
    expect([stored('g'), stored('f')]).toEqual(['gee\n', 'theirs\n'])
    expect(DEC.decode(await ws.vfs.read('/s3/f'))).toBe('theirs\n')
    expect(await ws.vfs.batchWrite([['/s3/f', ENC.encode('mine\n')]])).toEqual([null])
    expect(stored('f')).toBe('mine\n')
  })

  it('refuses a write past the staged limit with EDQUOT', async () => {
    // Writes up to the limit are held and land; the one past it fails as a
    // write past a quota does.
    const ws = workspace({ limit: 0, stagedLimit: 8 })
    const [code, , err] = await run(
      ws,
      'printf 1234 | tee /s3/a > /dev/null; printf 123456789 > /s3/b',
    )
    expect([code, err]).toEqual([1, 'bash: line 1: /s3/b: Disk quota exceeded\n'])
    expect([stored('a'), stored('b')]).toEqual(['1234', null])
  })

  it.each([
    ['a changed file', 'f', 'cat /s3/f'],
    ['a file made', 'n', 'cat /s3/n'],
  ] as const)('has the store refuse %s after the check', async (_, key, read) => {
    // The landing's check passes, then another client writes before the
    // landing does: the write carries the version it was based on, so the
    // store refuses it rather than overwrite theirs.
    const ws = workspace()
    await run(ws, read)
    const unchanged = checks.unchanged
    const raced = vi.spyOn(checks, 'unchanged').mockImplementation(async function (
      this: unknown,
      files,
      mounts,
    ) {
      await unchanged.call(this, files, mounts)
      theirs(key)
    })
    try {
      expect(await run(ws, `echo mine > /s3/${key}`)).toEqual([
        1,
        '',
        `bash: line 1: /s3/${key}: ${STALE}\n`,
      ])
      expect(stored(key)).toBe('theirs\n')
    } finally {
      raced.mockRestore()
    }
  })

  it('waits for every write of a landing before a failed one reports', async () => {
    // The landing holds its names until every write it started is done, so
    // no later write to them lands under one still running. /s3/b was
    // written, so only /s3/a reports the failure.
    const finished: string[] = []
    const runs = writes.run
    const slow = vi.spyOn(writes, 'run').mockImplementation(async function (
      this: unknown,
      call,
      ...rest
    ) {
      if (call.namesHeld !== true) return runs.call(this, call, ...rest)
      if (call.path.virtual === '/s3/a')
        throw Object.assign(new Error('Permission denied'), { code: 'EACCES' })
      await new Promise((resolve) => setTimeout(resolve, 50))
      const result = await runs.call(this, call, ...rest)
      finished.push(call.path.virtual)
      return result
    })
    try {
      const ws = workspace()
      const outcomes = await ws.vfs.batchWrite([
        ['/s3/a', ENC.encode('a')],
        ['/s3/b', ENC.encode('b')],
      ])
      expect(outcomes.map((outcome) => outcome !== null)).toEqual([true, false])
      expect(finished).toEqual(['/s3/b'])
    } finally {
      slow.mockRestore()
    }
  })

  it('refuses a resize past the staged limit before making its bytes', async () => {
    // A terabyte of zeros is never made: the size it would leave is checked
    // against the room first.
    const ws = workspace()
    const [code, , err] = await run(ws, 'truncate -s 1099511627776 /s3/f')
    expect([code, err.includes('Disk quota exceeded')]).toEqual([1, true])
    expect(stored('f')).toBe('one\n')
  })

  it('lands what a unit held before the write that passed the limit', async () => {
    // tee holds /s3/a, then the redirect's write to /s3/b passes the limit:
    // what the unit held before it lands, and /s3/b is left as the redirect
    // made it, empty, as a shell's write past a quota leaves it.
    const ws = workspace({ limit: 0, stagedLimit: 8 })
    const [code, , err] = await run(ws, 'printf 12345 | tee /s3/a > /s3/b')
    expect([code, err]).toEqual([1, 'bash: line 1: /s3/b: Disk quota exceeded\n'])
    expect([stored('a'), stored('b')]).toEqual(['12345', ''])
  })

  it('takes staged_limit as the docs spell it', async () => {
    const ws = workspace({ limit: 0, staged_limit: 8 } as CacheConfig)
    const [code, , err] = await run(ws, 'printf 123456789 > /s3/b')
    expect([code, err]).toEqual([1, 'bash: line 1: /s3/b: Disk quota exceeded\n'])
  })

  it('holds what a streamed tee writes as its output is pulled', async () => {
    // tee writes as its output is pulled, after the command returned: the
    // writes still join its unit, so the landing is checked.
    const ws = workspace()
    expect(await run(ws, 'cat /s3/f')).toEqual([0, 'one\n', ''])
    theirs()
    const [code, , err] = await run(ws, 'cat /s3/g | tee /s3/f')
    expect([code, err]).toEqual([1, `bash: line 1: /s3/f: ${STALE}\n`])
    expect(stored('f')).toBe('theirs\n')
  })

  it('holds what a streamed tee writes on two mounts as its output is pulled', async () => {
    // tee over two mounts runs as one relay, which writes as its output is
    // pulled too: both writes join the unit, so neither lands over the change.
    const ws = new Workspace(
      {
        '/s3': new Mount(s3Vfs(), { mode: MountMode.WRITE, write: WritePolicy.STAGED }),
        '/ram': new Mount(new RAMVFS(), { mode: MountMode.WRITE, write: WritePolicy.STAGED }),
      },
      { mode: MountMode.WRITE },
    )
    built.push(ws)
    expect(await run(ws, 'cat /s3/f')).toEqual([0, 'one\n', ''])
    theirs()
    const [code, , err] = await run(ws, 'cat /s3/g | tee /ram/x /s3/f')
    expect([code, err]).toEqual([1, `bash: line 1: /s3/f: ${STALE}\n`])
    expect(stored('f')).toBe('theirs\n')
    expect((await run(ws, 'cat /ram/x'))[0]).toBe(1)
  })

  it('fails only its own file for a change during the writes', async () => {
    // Both files pass the check; /s3/g changes while the writes run, so the
    // store refuses it alone. /s3/f was written, and its answer says so.
    const backend = SerialWrites.prototype as unknown as {
      run: (
        this: unknown,
        call: { namesHeld?: boolean; path: { virtual: string } },
        ...rest: unknown[]
      ) => Promise<unknown>
    }
    const runs = backend.run
    const racing = vi.spyOn(backend, 'run').mockImplementation(async function (
      this: unknown,
      call,
      ...rest
    ) {
      if (call.namesHeld === true && call.path.virtual === '/s3/g') {
        await new Promise((resolve) => setTimeout(resolve, 50))
        theirs('g')
      }
      return runs.call(this, call, ...rest)
    })
    try {
      const ws = workspace()
      expect(DEC.decode(await ws.vfs.read('/s3/f'))).toBe('one\n')
      expect(DEC.decode(await ws.vfs.read('/s3/g'))).toBe('gee\n')
      const outcomes = await ws.vfs.batchWrite([
        ['/s3/f', ENC.encode('mine\n')],
        ['/s3/g', ENC.encode('mine\n')],
      ])
      expect(outcomes[0]).toBeNull()
      expect(outcomes[1]).toMatchObject({ code: 'STALE_WRITE' })
      expect([stored('f'), stored('g')]).toEqual(['mine\n', 'theirs\n'])
    } finally {
      racing.mockRestore()
    }
  })

  it('fails a refused file reached through a link', async () => {
    // /s3/alias/../f reaches /s3/nested/f through the link, not /s3/f: the
    // answer follows the file the write held.
    mock.store.set('b', 'nested/f', ENC.encode('one\n'))
    mock.store.set('b', 'nested/dir/x', ENC.encode('x'))
    const ws = workspace()
    await ws.vfs.symlink('/s3/alias', '/s3/nested/dir')
    expect(DEC.decode(await ws.vfs.read('/s3/nested/f'))).toBe('one\n')
    mock.store.set('b', 'nested/f', ENC.encode('theirs\n'))
    const outcomes = await ws.vfs.batchWrite([['/s3/alias/../f', ENC.encode('mine\n')]])
    expect(outcomes[0]).toMatchObject({ code: 'STALE_WRITE' })
    expect([stored('nested/f'), stored('f')]).toEqual(['theirs\n', 'one\n'])
  })

  it('fails a refused file named from the root', async () => {
    // A path without its leading slash is written from the root, and the
    // refusal reaches it the same way.
    const ws = workspace()
    expect(DEC.decode(await ws.vfs.read('/s3/f'))).toBe('one\n')
    theirs()
    const outcomes = await ws.vfs.batchWrite([['s3/f', ENC.encode('mine\n')]])
    expect(outcomes.map((outcome) => (outcome as { code?: string } | null)?.code ?? null)).toEqual([
      'STALE_WRITE',
    ])
    expect(stored('f')).toBe('theirs\n')
  })

  it('fails only its own file for a link loop in a batch', async () => {
    // The loop's write says why it failed; the other file still lands.
    const ws = workspace()
    await ws.vfs.symlink('/s3/one', '/s3/two')
    await ws.vfs.symlink('/s3/two', '/s3/one')
    const outcomes = await ws.vfs.batchWrite([
      ['/s3/a', ENC.encode('a')],
      ['/s3/one/x', ENC.encode('x')],
    ])
    expect(outcomes[0]).toBeNull()
    expect(outcomes[1]).toBeInstanceOf(Error)
    expect(stored('a')).toBe('a')
  })

  it('lands a batchWrite call inside its admission', async () => {
    // A capture waits for the whole landing, not just the held writes.
    const held: boolean[] = []
    const unchanged = checks.unchanged
    const watched = vi.spyOn(checks, 'unchanged').mockImplementation(async function (
      this: unknown,
      files,
      mounts,
    ) {
      held.push(currentCaller().writeHeld)
      await unchanged.call(this, files, mounts)
    })
    try {
      const ws = workspace()
      expect(await ws.vfs.batchWrite([['/s3/a', ENC.encode('a')]])).toEqual([null])
      expect(held).toEqual([true])
    } finally {
      watched.mockRestore()
    }
  })

  it('fails only the files a refused landing held', async () => {
    // The RAM file landed at once; only the staged file reports the refusal.
    const ws = new Workspace(
      {
        '/s3': new Mount(s3Vfs(), { mode: MountMode.WRITE, write: WritePolicy.STAGED }),
        '/ram': new Mount(new RAMVFS(), { mode: MountMode.WRITE }),
      },
      { mode: MountMode.WRITE },
    )
    built.push(ws)
    expect(DEC.decode(await ws.vfs.read('/s3/f'))).toBe('one\n')
    theirs()
    const outcomes = await ws.vfs.batchWrite([
      ['/s3/f', ENC.encode('mine\n')],
      ['/ram/x', ENC.encode('x')],
    ])
    expect(outcomes.map((outcome) => (outcome as { code?: string } | null)?.code ?? null)).toEqual([
      'STALE_WRITE',
      null,
    ])
    expect(DEC.decode(await ws.vfs.read('/ram/x'))).toBe('x')
  })

  describe('after a crash', () => {
    class LastingStore extends RAMWorkspaceStateStore {
      override readonly outlivesProcess: boolean = true
    }
    interface Landing {
      land: (
        this: unknown,
        mount: unknown,
        files: readonly StagedFile[],
        caller: unknown,
      ) => Promise<void>
      uncommit: (landing: unknown) => Promise<void>
    }
    const landing = HeldWrites.prototype as unknown as Landing
    let shared: RAMFileCacheStore
    registerFileCacheStore('staged-crash' as CacheType, () => shared)

    const lapsed = (store: RAMWorkspaceStateStore): Promise<StagedLanding[]> =>
      new WorkspaceMeta('w', store, new SessionManager('default'), false, {
        owner: () => Promise.resolve({ host: '', pid: 0, started: 0 }),
        ownerRuns: () => Promise.resolve(false),
      }).lapsedLandings()

    const restarted = (store: RAMWorkspaceStateStore, bucket = 'b'): Workspace =>
      new Workspace(
        { '/s3': new Mount(s3Vfs(bucket), { mode: MountMode.WRITE, write: WritePolicy.STAGED }) },
        {
          mode: MountMode.WRITE,
          store,
          workspaceId: 'w',
          cache: { type: 'staged-crash' as CacheType, limit: 0 },
        },
      )

    // Land /s3/f of a two-file landing, then stop as a crash would: nothing
    // after it runs, so its record stays, and the workspace's close leaves
    // the cache as a crash leaves it.
    const crashAfterOneFile = async (store: RAMWorkspaceStateStore): Promise<void> => {
      const land = landing.land
      const cut = vi.spyOn(landing, 'land').mockImplementation(async function (
        this: unknown,
        mount,
        files,
        caller,
      ) {
        const first = files.filter((held) => held.path.virtual === '/s3/f')
        await land.call(this, mount, first, caller)
        throw new Error('crash')
      })
      const kept = vi.spyOn(landing, 'uncommit').mockResolvedValue(undefined)
      const ws = restarted(store)
      try {
        await expect(
          ws.vfs.batchWrite([
            ['/s3/f', ENC.encode('mine\n')],
            ['/s3/n', ENC.encode('new\n')],
          ]),
        ).rejects.toThrow('crash')
      } finally {
        cut.mockRestore()
        kept.mockRestore()
        const clear = vi.spyOn(shared, 'clear').mockResolvedValue(undefined)
        const close = vi.spyOn(shared, 'close').mockResolvedValue(undefined)
        try {
          await ws.close()
        } finally {
          clear.mockRestore()
          close.mockRestore()
        }
      }
    }

    it.each([
      ['redis', true],
      ['ram', false],
    ] as const)('lets a restart finish a landing a crash cut off (%s)', async (_, outlives) => {
      // The first file landed before the crash and moved, so the restart
      // leaves it; the second is still missing as it was, so the restart
      // writes it from the bytes the cache kept. A cache that does not
      // outlive the process kept none, so the restart can only name the file.
      shared = new RAMFileCacheStore()
      shared.outlivesProcess = outlives
      const store = new LastingStore()
      await crashAfterOneFile(store)
      expect([stored('f'), stored('n')]).toEqual(['mine\n', null])
      const stopped = vi.spyOn(WorkspaceMeta.prototype, 'ownerRuns').mockResolvedValue(false)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      try {
        const ws = restarted(store)
        built.push(ws)
        const kept = (await lapsed(store)).flatMap((each) =>
          each.files.flatMap((file) => file.kept ?? []),
        )
        expect(kept).toHaveLength(outlives ? 2 : 0)
        expect((await run(ws, 'cat /s3/f'))[1]).toBe('mine\n')
        expect(stored('n')).toBe(outlives ? 'new\n' : null)
        const warned = warn.mock.calls.some(
          ([message]) =>
            String(message).includes('/s3/n') && String(message).includes('Redis cache'),
        )
        expect(warned).toBe(!outlives)
        expect(await lapsed(store)).toEqual([])
        expect(await Promise.all(kept.map((key) => shared.get(key)))).toEqual(kept.map(() => null))
      } finally {
        stopped.mockRestore()
        warn.mockRestore()
      }
    })

    it('closes only once a pass finishing a cut-off landing ends', async () => {
      // A waiter that gives up on the pass leaves it running; teardown waits
      // for it rather than close what it writes through, so the replay ends
      // before the cache closes, however long the rest of teardown takes.
      shared = new RAMFileCacheStore()
      shared.outlivesProcess = true
      const store = new LastingStore()
      await crashAfterOneFile(store)
      const stopped = vi.spyOn(WorkspaceMeta.prototype, 'ownerRuns').mockResolvedValue(false)
      const finishing = HeldWrites.prototype as unknown as {
        finishLanding: (this: unknown, landing: unknown, caller: unknown) => Promise<string[]>
      }
      const finish = finishing.finishLanding
      let entered!: () => void
      const started = new Promise<void>((resolve) => {
        entered = resolve
      })
      let release!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const held = vi.spyOn(finishing, 'finishLanding').mockImplementation(async function (
        this: unknown,
        landing,
        caller,
      ) {
        entered()
        await gate
        const unfinished = await finish.call(this, landing, caller)
        order.push('replayed')
        return unfinished
      })
      const order: string[] = []
      const cacheClose = shared.close.bind(shared)
      const closedCache = vi.spyOn(shared, 'close').mockImplementation(async () => {
        order.push('cache closed')
        await cacheClose()
      })
      try {
        const ws = restarted(store)
        built.push(ws)
        const loaded = ws.ensureSessionsLoaded()
        const first = await Promise.race([
          started.then(() => 'entered'),
          loaded.then(() => 'loaded'),
        ])
        expect(first).toBe('entered')
        const closing = ws.close()
        await Promise.race([closing, new Promise((resolve) => setTimeout(resolve, 200))])
        release()
        await Promise.all([loaded, closing])
        expect(order).toEqual(['replayed', 'cache closed'])
        expect(stored('n')).toBe('new\n')
      } finally {
        release()
        held.mockRestore()
        closedCache.mockRestore()
        stopped.mockRestore()
      }
    })

    it('starts no pass finishing a cut-off landing once closing began', async () => {
      // Recovery writes through what teardown closes: once closing began, none
      // starts, and the landing waits for the next start.
      shared = new RAMFileCacheStore()
      shared.outlivesProcess = true
      const store = new LastingStore()
      await crashAfterOneFile(store)
      const stopped = vi.spyOn(WorkspaceMeta.prototype, 'ownerRuns').mockResolvedValue(false)
      const finishing = HeldWrites.prototype as unknown as {
        finishLanding: (this: unknown, landing: unknown, caller: unknown) => Promise<string[]>
      }
      const counted = vi.spyOn(finishing, 'finishLanding').mockResolvedValue([])
      try {
        const ws = restarted(store)
        const closing = ws.close()
        await ws.ensureSessionsLoaded().catch(() => undefined)
        await closing
        expect(counted).not.toHaveBeenCalled()
        expect(stored('n')).toBeNull()
      } finally {
        counted.mockRestore()
        stopped.mockRestore()
      }
    })

    it.each([['read'], ['replay'], ['claimed']] as const)(
      'keeps recorded a landing a restart cannot finish (%s)',
      async (fault) => {
        // The record cannot be read, the replay fails, or another start took
        // the landing: this start writes nothing of it and leaves the record
        // for the start that can, warning where something failed.
        shared = new RAMFileCacheStore()
        shared.outlivesProcess = true
        const store = new LastingStore()
        await crashAfterOneFile(store)
        const stopped = vi.spyOn(WorkspaceMeta.prototype, 'ownerRuns').mockResolvedValue(false)
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const finishing = HeldWrites.prototype as unknown as {
          finishLanding: (this: unknown, landing: unknown, caller: unknown) => Promise<string[]>
        }
        const broken =
          fault === 'read'
            ? vi
                .spyOn(WorkspaceMeta.prototype, 'lapsedLandings')
                .mockRejectedValueOnce(new Error('record unreadable'))
            : fault === 'replay'
              ? vi.spyOn(finishing, 'finishLanding').mockRejectedValue(new Error('store down'))
              : vi.spyOn(WorkspaceMeta.prototype, 'claimLanding').mockResolvedValue(false)
        try {
          const ws = restarted(store)
          built.push(ws)
          await run(ws, 'true')
          broken.mockRestore()
          expect(stored('n')).toBeNull()
          expect(await lapsed(store)).toHaveLength(1)
          const warned = {
            read: 'could not read the staged writes',
            replay: 'the next start tries again',
            claimed: null,
          }[fault]
          const said = warn.mock.calls.some(([message]) => String(message).includes(warned ?? ''))
          expect(warned === null || said).toBe(true)
        } finally {
          broken.mockRestore()
          stopped.mockRestore()
          warn.mockRestore()
        }
      },
    )

    it('leaves a file whose prefix mounts another store after the restart', async () => {
      // /s3 mounts another bucket after the restart: the landing's files were
      // bound for the first one, so none is written to the second.
      shared = new RAMFileCacheStore()
      shared.outlivesProcess = true
      const store = new LastingStore()
      await crashAfterOneFile(store)
      const stopped = vi.spyOn(WorkspaceMeta.prototype, 'ownerRuns').mockResolvedValue(false)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      try {
        const ws = restarted(store, 'c')
        built.push(ws)
        await run(ws, 'true')
        expect([...mock.store.objects('c').keys()]).toEqual([])
        expect(stored('n')).toBeNull()
        expect(warn.mock.calls.some(([message]) => String(message).includes('/s3/n'))).toBe(true)
      } finally {
        stopped.mockRestore()
        warn.mockRestore()
      }
    })

    it('leaves a file of a store that names no location after the restart', async () => {
      // A store that does not say where its files live (Box, Dropbox) cannot
      // be told from another account or folder of the same service, so a
      // restart writes none of its files and names them.
      shared = new RAMFileCacheStore()
      shared.outlivesProcess = true
      const store = new LastingStore()
      const nowhere = vi
        .spyOn(
          Object.getPrototypeOf(s3Vfs()) as { storageLocation: () => string | null },
          'storageLocation',
        )
        .mockReturnValue(null)
      const stopped = vi.spyOn(WorkspaceMeta.prototype, 'ownerRuns').mockResolvedValue(false)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      try {
        await crashAfterOneFile(store)
        const ws = restarted(store)
        built.push(ws)
        await run(ws, 'true')
        expect(stored('n')).toBeNull()
        expect(warn.mock.calls.some(([message]) => String(message).includes('/s3/n'))).toBe(true)
      } finally {
        nowhere.mockRestore()
        stopped.mockRestore()
        warn.mockRestore()
      }
    })

    it('names a file whose version a restart cannot read', async () => {
      shared = new RAMFileCacheStore()
      shared.outlivesProcess = true
      const store = new LastingStore()
      await crashAfterOneFile(store)
      const stopped = vi.spyOn(WorkspaceMeta.prototype, 'ownerRuns').mockResolvedValue(false)
      const unknown = vi.spyOn(checks, 'versionNow').mockResolvedValue(null)
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      try {
        const ws = restarted(store)
        built.push(ws)
        await run(ws, 'true')
        expect(stored('n')).toBeNull()
        const named = (path: string): boolean =>
          warn.mock.calls.some(([message]) => String(message).includes(path))
        expect([named('/s3/f'), named('/s3/n')]).toEqual([true, true])
      } finally {
        stopped.mockRestore()
        unknown.mockRestore()
        warn.mockRestore()
      }
    })

    it('lands without a record when a version only the record needs cannot be read', async () => {
      // Appends are checked against nothing, so only the record needs their
      // versions; a probe that fails leaves the landing to go on without one.
      shared = new RAMFileCacheStore()
      const down = vi.spyOn(checks, 'versionNow').mockRejectedValue(new Error('stat failed'))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      try {
        const ws = restarted(new LastingStore())
        built.push(ws)
        expect(await run(ws, 'echo x | tee -a /s3/f >> /s3/g')).toEqual([0, '', ''])
        expect([stored('f'), stored('g')]).toEqual(['one\nx\n', 'gee\nx\n'])
        expect(
          warn.mock.calls.some(([message]) => String(message).includes('without a record')),
        ).toBe(true)
      } finally {
        down.mockRestore()
        warn.mockRestore()
      }
    })

    it('lands without a record when the record cannot be written', async () => {
      shared = new RAMFileCacheStore()
      const refused = vi
        .spyOn(WorkspaceMeta.prototype, 'beginLanding')
        .mockRejectedValue(new Error('store down'))
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      try {
        const ws = restarted(new LastingStore())
        built.push(ws)
        expect(
          await ws.vfs.batchWrite([
            ['/s3/f', ENC.encode('mine\n')],
            ['/s3/n', ENC.encode('new\n')],
          ]),
        ).toEqual([null, null])
        expect([stored('f'), stored('n')]).toEqual(['mine\n', 'new\n'])
        expect(
          warn.mock.calls.some(([message]) => String(message).includes('without a record')),
        ).toBe(true)
      } finally {
        refused.mockRestore()
        warn.mockRestore()
      }
    })

    it('leaves no record once a landing finishes', async () => {
      shared = new RAMFileCacheStore()
      const store = new LastingStore()
      const ws = restarted(store)
      built.push(ws)
      expect(
        await ws.vfs.batchWrite([
          ['/s3/f', ENC.encode('mine\n')],
          ['/s3/n', ENC.encode('new\n')],
        ]),
      ).toEqual([null, null])
      expect(await lapsed(store)).toEqual([])
    })
  })
})
