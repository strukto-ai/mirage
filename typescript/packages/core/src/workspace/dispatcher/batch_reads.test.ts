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

import { expect, it, vi } from 'vitest'
import { stderrStr, stdoutStr } from '../../../tests/workspace/fixtures/workspace_fixture.ts'
import { Stage, StagedRoom } from '../../cache/staged/stage.ts'
import { SESSION_SCOPED, type SessionScopedMixin } from '../../policy/mixin.ts'
import { SessionProfile } from '../../policy/profile.ts'
import type { Policy } from '../../policy/base.ts'
import type { PolicyMethod } from '../../policy/types.ts'
import { bindCaller, currentCaller, setCurrentSession } from '../../context/session_context.ts'
import { eacces, MissingPathError } from '../../errors/fs.ts'
import { recordingScope } from '../../observe/context.ts'
import { captureLogs } from '../../test-utils.ts'
import {
  type FileEntry,
  type FileRead,
  FileStat,
  FileType,
  MountMode,
  PathSpec,
} from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { SessionState } from '../session/session.ts'
import { Workspace } from '../workspace/workspace.ts'
import { READ_AHEAD_BYTES } from '../planner/constants.ts'
import { FileBatch } from './search_batch.ts'
import {
  IndexedRAM,
  encode,
  APPLE_QUERY,
  hit,
  search,
} from '../../../tests/workspace/fixtures/search_hits.ts'

type BatchReadRest = [unknown, unknown, unknown, unknown]

type BatchReadCall = (path: PathSpec, ...rest: BatchReadRest) => Promise<unknown>

class BareHits extends IndexedRAM {
  readonly groups: string[][] = []
  error: Error | null = null
  revision: string | null = null

  constructor(
    hits: FileEntry[],
    private readonly data: ReadonlyMap<string, string>,
  ) {
    super(hits)
  }

  override async *readMany(paths: readonly PathSpec[]): AsyncIterable<FileRead | MissingPathError> {
    this.groups.push(paths.map((p) => p.virtual))
    await Promise.resolve()
    if (this.error !== null) throw this.error
    for (const path of paths) {
      const data = this.data.get(path.virtual)
      if (data === undefined) {
        yield new MissingPathError(path)
        continue
      }
      const bytes = encode(data)
      yield this.revision === null
        ? { path, data: bytes }
        : {
            path,
            data: bytes,
            stat: new FileStat({
              name: path.virtual.split('/').at(-1) ?? '',
              type: FileType.FILE,
              size: bytes.byteLength,
              revision: this.revision,
            }),
          }
    }
  }
}

function bare(key: string, size = 6, revision: string | null = null): FileEntry {
  return {
    path: PathSpec.fromStrPath(`/db/${key}`, key),
    stat: new FileStat({ name: key.split('/').at(-1) ?? '', type: FileType.FILE, size, revision }),
  }
}

it('reads search hits that came without their bytes together', async () => {
  const [a, b, c, d] = (['a', 'b', 'c', 'd'] as const).map((key) =>
    PathSpec.fromStrPath(`/db/${key}`),
  ) as [PathSpec, PathSpec, PathSpec, PathSpec]
  const mount = new BareHits(
    ['a', 'b', 'c', 'd'].map((key) => bare(key)),
    new Map([a, b, c].map((path) => [path.virtual, 'apple\n'])),
  )
  const ws = new Workspace({ '/db': mount })
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      const batch = await search(ws, '/db')
      await expect(batch.read(b)).resolves.toEqual(encode('apple\n'))
      // d is gone: reading it asks once more, with the bytes the first read
      // held but did not serve yet, and the walk reads it alone.
      await expect(batch.read(d)).resolves.toBeNull()
      await expect(batch.read(a)).resolves.toEqual(encode('apple\n'))
      await expect(batch.read(c)).resolves.toEqual(encode('apple\n'))
      await expect(batch.read(d)).resolves.toBeNull()
      expect(mount.groups).toEqual([
        [b.virtual, c.virtual, d.virtual, a.virtual],
        [d.virtual, a.virtual, c.virtual],
      ])
    })
  } finally {
    await ws.close()
  }
})

it('leaves search hits to single reads when their batch fails', async () => {
  const [a, b] = (['a', 'b'] as const).map((key) => PathSpec.fromStrPath(`/db/${key}`)) as [
    PathSpec,
    PathSpec,
  ]
  const mount = new BareHits([bare('a'), bare('b')], new Map())
  const denied = eacces(a, 'denied')
  mount.error = denied
  const ws = new Workspace({ '/db': mount })
  const logs = captureLogs()
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      const batch = await search(ws, '/db')
      await expect(batch.read(a)).resolves.toBeNull()
      await expect(batch.read(b)).resolves.toBeNull()
    })
    expect(mount.groups).toEqual([[a.virtual, b.virtual]])
    expect(
      logs.records.filter((record) => record.name === 'mirage.workspace.dispatcher.batch_reads'),
    ).toEqual([
      {
        name: 'mirage.workspace.dispatcher.batch_reads',
        level: 'debug',
        message: 'hits on /db read one by one',
        error: denied,
      },
    ])
  } finally {
    logs.restore()
    await ws.close()
  }
})

it('reads search hits in windows a held read-ahead fits', async () => {
  const names = Array.from({ length: 70 }, (_, index) => `f${String(index).padStart(2, '0')}`)
  const large = 'apple\n'.padEnd(600_000, '.')
  const data = new Map(names.map((name) => [`/db/${name}`, 'apple\n']))
  data.set('/db/mx', large)
  data.set('/db/my', large)
  const mount = new BareHits(
    [
      ...names.map((name) => bare(name)),
      bare('big', READ_AHEAD_BYTES + 1),
      ...['mx', 'my'].map((name) => bare(name, large.length)),
    ],
    data,
  )
  const ws = new Workspace({ '/db': mount })
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      const batch = await search(ws, '/db')
      for (const name of [...names, 'mx', 'my']) {
        const path = PathSpec.fromStrPath(`/db/${name}`)
        const bytes = await batch.read(path)
        // Compared as text: a deep compare of each byte of the large files
        // is slow under coverage.
        expect(bytes === null ? null : new TextDecoder().decode(bytes)).toBe(data.get(path.virtual))
      }
      // No window holds big, so its own read reads it.
      await expect(batch.read(PathSpec.fromStrPath('/db/big'))).resolves.toBeNull()
      expect(mount.groups).toEqual([
        names.slice(0, 64).map((name) => `/db/${name}`),
        [...names.slice(64).map((name) => `/db/${name}`), '/db/mx'],
        ['/db/my'],
      ])
    })
  } finally {
    await ws.close()
  }
})

it('fetches no hit bytes while a policy watches reads', async () => {
  const a = PathSpec.fromStrPath('/db/a')
  const mount = new BareHits([bare('a')], new Map([[a.virtual, 'apple\n']]))
  const ws = new Workspace({ '/db': mount })
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      const batch = await search(ws, '/db')
      ws.policies.add({ postVfs: () => Promise.resolve(null) })
      await expect(batch.read(a)).resolves.toBeNull()
      expect(mount.groups).toEqual([])
    })
  } finally {
    await ws.close()
  }
})

it('keeps the row a hit read answers with', async () => {
  const a = PathSpec.fromStrPath('/db/a')
  const mount = new BareHits([bare('a', 6, 'v1')], new Map([[a.virtual, 'apple v2\n']]))
  mount.revision = 'v2'
  const ws = new Workspace({ '/db': mount })
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      const [, records] = await recordingScope(async () => {
        const batch = await search(ws, '/db')
        await expect(batch.read(a)).resolves.toEqual(encode('apple v2\n'))
      })
      const reads = records.filter((record) => record.op === 'read')
      expect(reads.map((record) => [record.path, record.revision])).toEqual([[a.virtual, 'v2']])
    })
  } finally {
    await ws.close()
  }
})

it('fetches no hit past the walk limit', async () => {
  const names = Array.from({ length: 6 }, (_, index) => `f${String(index)}`)
  const mount = new BareHits(
    names.map((name) => bare(name)),
    new Map(names.map((name) => [`/db/${name}`, 'apple\n'])),
  )
  mount.walkLimit = 3
  const ws = new Workspace({ '/db': mount })
  try {
    const result = await ws.shell('grep -rl apple /db')
    expect([result.exitCode, stdoutStr(result), stderrStr(result)]).toEqual([
      2,
      '/db/f0\n/db/f1\n/db/f2\n',
      'grep: /db: stopped after 3 files (walk_limit); narrow the path\n',
    ])
    // The walk stops at its third file, so no read reaches past it.
    expect(mount.groups).toEqual([['/db/f0', '/db/f1', '/db/f2']])
  } finally {
    await ws.close()
  }
})

it('fetches search hits in the order the walk reads them', async () => {
  const keys = ['a/one', 'a.txt', 'b.txt']
  const mount = new BareHits(
    keys.map((key) => bare(key)),
    new Map(keys.map((key) => [`/db/${key}`, 'apple\n'])),
  )
  mount.store.dirs.add('/a')
  for (const key of keys) mount.store.files.set(`/${key}`, encode('apple\n'))
  mount.walkLimit = 2
  const ws = new Workspace({ '/db': mount })
  try {
    const result = await ws.shell('grep -rl apple /db')
    expect([result.exitCode, stdoutStr(result), stderrStr(result)]).toEqual([
      2,
      '/db/a/one\n/db/a.txt\n',
      'grep: /db: stopped after 2 files (walk_limit); narrow the path\n',
    ])
    // A walk reads a/one before a.txt, though a.txt sorts first.
    expect(mount.groups).toEqual([['/db/a/one', '/db/a.txt']])
  } finally {
    await ws.close()
  }
})

it('asks no more once a policy speaks for the session while the search runs', async () => {
  class Later implements Policy, SessionScopedMixin {
    readonly [SESSION_SCOPED] = true as const
    on = false
    wantsFor(method: string): Promise<boolean> {
      return Promise.resolve(this.on && method === 'postVfs')
    }
    postVfs(): Promise<null> {
      return Promise.resolve(null)
    }
  }

  const later = new Later()
  const mount = new IndexedRAM([hit('/db/a', 'a', 'apple\n')])
  mount.store.files.set('/a', encode('apple\n'))
  mount.store.files.set('/b', encode('other\n'))
  const ws = new Workspace({ '/db': mount }, { policies: [later] })
  mount.beforeYield = async () => {
    if (mount.searches !== 1 || later.on) return
    later.on = true
    await ws.registry.dropCaches(null)
  }
  try {
    const result = await ws.shell('rg -l apple /db')
    expect(mount.searches).toBe(1)
    expect(stdoutStr(result)).toBe('/db/a\n')
    expect(result.exitCode).toBe(0)
  } finally {
    await ws.close()
  }
})

it('fetches nothing once a policy lands while the hits are admitted', async () => {
  const a = PathSpec.fromStrPath('/db/a')
  const mount = new BareHits(
    ['a', 'b', 'c'].map((key) => bare(key)),
    new Map(['a', 'b', 'c'].map((key) => [`/db/${key}`, 'apple\n'])),
  )
  const ws = new Workspace({ '/db': mount })
  const { batches } = (
    ws as unknown as { dispatcher: { batches: { batchReadCall: BatchReadCall } } }
  ).dispatcher
  const admit = batches.batchReadCall.bind(batches)
  const admitted: string[] = []
  const spy = vi
    .spyOn(batches, 'batchReadCall')
    .mockImplementation(async (path: PathSpec, ...rest: BatchReadRest) => {
      admitted.push(path.virtual)
      if (admitted.length === 2) ws.policies.add({ postVfs: () => Promise.resolve(null) })
      return await admit(path, ...rest)
    })
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      const batch = await search(ws, '/db')
      await expect(batch.read(a)).resolves.toBeNull()
    })
    expect(admitted).toEqual(['/db/a', '/db/b', '/db/c'])
    expect(mount.groups).toEqual([])
  } finally {
    spy.mockRestore()
    await ws.close()
  }
})

it('fetches nothing once a policy lands after the last check', async () => {
  const a = PathSpec.fromStrPath('/db/a')
  const mount = new BareHits(
    ['a', 'b', 'c'].map((key) => bare(key)),
    new Map(['a', 'b', 'c'].map((key) => [`/db/${key}`, 'apple\n'])),
  )
  const ws = new Workspace({ '/db': mount })
  const { batches } = (
    ws as unknown as { dispatcher: { batches: { batchReadCall: BatchReadCall } } }
  ).dispatcher
  const admit = batches.batchReadCall.bind(batches)
  const ask = ws.policies.wantsFor.bind(ws.policies)
  const admitted: string[] = []
  const landed: string[] = []
  const admitting = vi
    .spyOn(batches, 'batchReadCall')
    .mockImplementation(async (path: PathSpec, ...rest: BatchReadRest) => {
      admitted.push(path.virtual)
      return await admit(path, ...rest)
    })
  const asking = vi
    .spyOn(ws.policies, 'wantsFor')
    .mockImplementation(async (method: PolicyMethod, sessionId: string) => {
      const wanted = await ask(method, sessionId)
      // The last check answers no, and a policy lands right after it.
      if (method === 'postVfs' && admitted.length === 3 && landed.length === 0) {
        landed.push(method)
        ws.policies.add({ postVfs: () => Promise.resolve(null) })
      }
      return wanted
    })
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      const batch = await search(ws, '/db')
      await expect(batch.read(a)).resolves.toBeNull()
    })
    expect(landed).toEqual(['postVfs'])
    expect(mount.groups).toEqual([])
  } finally {
    admitting.mockRestore()
    asking.mockRestore()
    await ws.close()
  }
})

it('leaves denied reads to the walk', async () => {
  const mount = new IndexedRAM([hit('/db/a', 'a')])
  mount.store.files.set('/a', encode('apple\n'))
  mount.store.files.set('/b', encode('other\n'))
  const ws = new Workspace({ '/db': mount })
  try {
    ws.createSession('limited', {
      profile: SessionProfile({
        commands: { '*': { decision: 'deny', reason: 'sealed', paths: ['/db/b'] } },
      }),
    })
    const result = await ws.shell('rg -i apple /db', { sessionId: 'limited' })
    expect(stdoutStr(result)).toBe('/db/a:apple\n')
    expect(stderrStr(result)).toContain('Permission denied')
    expect(result.exitCode).toBe(2)
    expect(mount.searches).toBe(0)
  } finally {
    await ws.close()
  }
})

class BatchRAM extends RAMVFS {
  readonly groups: string[][] = []

  override async *readMany(paths: readonly PathSpec[]): AsyncIterable<FileRead> {
    this.groups.push(paths.map((p) => p.virtual))
    for (const path of paths) {
      await Promise.resolve()
      if (path.vfsPath === 'bad') throw new TypeError('invalid batch')
      yield { path: PathSpec.fromStrPath(path.virtual, 'wrong'), data: encode('wrong') }
      yield { path, data: encode('apple') }
    }
  }
}

it('admits only safe names to a batch and rechecks policy', async () => {
  const mount = new BatchRAM()
  const ws = new Workspace({ '/db': mount, '/other': new RAMVFS() })
  const a = PathSpec.fromStrPath('/db/a')
  const pinned = PathSpec.fromStrPath('/db/pinned')
  try {
    await setCurrentSession(new SessionState({ sessionId: 'read' }), async () => {
      ws.namespace.mountFor('/db').revisions.set(pinned.virtual, 'v1')
      const offered = await ws.dispatch('read_many', a.virtual, [], {
        paths: [a, pinned, PathSpec.fromStrPath('/db/d/'), PathSpec.fromStrPath('/other/b')],
      })
      if (!(offered instanceof FileBatch)) throw new Error('expected a read batch')
      expect(offered.paths).toEqual(new Set([a.virtual]))
      await expect(offered.read(a)).resolves.toEqual(encode('apple'))
      expect(offered.coversTree).toBe(false)
      await expect(ws.dispatch('read_many', pinned.virtual)).resolves.toBeNull()
      ws.policies.add({ postVfs: () => Promise.resolve(null) })
      await expect(offered.read(a)).resolves.toBeNull()
      await expect(ws.dispatch('read_many', a.virtual)).resolves.toBeNull()
      expect(mount.groups).toEqual([[a.virtual]])
    })
  } finally {
    await ws.close()
  }
})

it('handles unsupported mounts and surfaces backend bugs', async () => {
  const ws = new Workspace({ '/db': new BatchRAM(), '/other': new RAMVFS() })
  try {
    await expect(ws.dispatch('read_many', '/other/a')).resolves.toBeNull()
    await expect(ws.dispatch('search_files', '/other/a', [APPLE_QUERY])).resolves.toBeNull()
    await expect(ws.dispatch('read_many', '/db/bad')).rejects.toThrow('invalid batch')
  } finally {
    await ws.close()
  }
})

it('prefers the cached body over new index data', async () => {
  const mount = new IndexedRAM([hit('/db/a', 'a')])
  Object.assign(mount, { cachesReads: true })
  mount.store.files.set('/a', encode('saved'))
  const ws = new Workspace({ '/db': mount }, { cache: {} })
  const path = PathSpec.fromStrPath('/db/a')
  try {
    await setCurrentSession(new SessionState({ sessionId: 'search' }), async () => {
      await expect(ws.vfs.read(path.virtual)).resolves.toEqual(encode('saved'))
      const batch = await search(ws, '/db')
      expect(batch.coversTree).toBe(false)
      await expect(batch.read(path)).resolves.toBeNull()
      await expect(ws.vfs.read(path.virtual)).resolves.toEqual(encode('saved'))
    })
  } finally {
    await ws.close()
  }
})

it('skips staged files before requesting a batch from the root mount', async () => {
  const mount = new BatchRAM()
  const ws = new Workspace({ '/': mount })
  const a = PathSpec.fromStrPath('/a')
  const b = PathSpec.fromStrPath('/b')
  const stage = new Stage(new StagedRoom(1 << 20))
  stage.hold(a, '/', encode('pending'), null)
  const session = new SessionState({ sessionId: 'read' })
  try {
    await bindCaller({ ...currentCaller(), stage, session }, async () => {
      const batch = await ws.dispatch('read_many', a.virtual, [], { paths: [b] })
      if (!(batch instanceof FileBatch)) throw new Error('expected a read batch')
      expect(mount.groups).toEqual([[b.virtual]])
      await expect(batch.read(a)).resolves.toBeNull()
      await expect(batch.read(b)).resolves.toEqual(encode('apple'))
    })
  } finally {
    await ws.close()
  }
})

it('keeps the namespace and drops a missing batch answer after a change', async () => {
  class MissingRAM extends RAMVFS {
    override async *readMany(paths: readonly PathSpec[]): AsyncIterable<MissingPathError> {
      for (const path of paths) {
        await Promise.resolve()
        yield new MissingPathError(path)
      }
    }
  }

  const ws = new Workspace({
    '/db': [new MissingRAM(), MountMode.WRITE],
    '/db/virtual/child': new RAMVFS(),
  })
  const virtual = PathSpec.fromStrPath('/db/virtual')
  const missing = PathSpec.fromStrPath('/db/missing')
  try {
    await setCurrentSession(new SessionState({ sessionId: 'read' }), async () => {
      const batch = await ws.dispatch('read_many', virtual.virtual, [], { paths: [missing] })
      if (!(batch instanceof FileBatch)) throw new Error('expected a read batch')
      await expect(batch.stat(virtual)).resolves.toBeNull()
      await expect(batch.read(virtual)).resolves.toBeNull()
      await expect(batch.stat(missing)).rejects.toHaveProperty('code', 'ENOENT')
      await expect(batch.read(missing)).rejects.toHaveProperty('code', 'ENOENT')
      const out = await ws.shell('cat /db/virtual')
      expect(new TextDecoder().decode(out.stderr)).toBe('cat: /db/virtual: Is a directory\n')
      expect(out.exitCode).toBe(1)

      await ws.vfs.write(missing.virtual, encode('landed'))
      await expect(batch.stat(missing)).resolves.toBeNull()
      await expect(batch.read(missing)).resolves.toBeNull()
    })
  } finally {
    await ws.close()
  }
})
