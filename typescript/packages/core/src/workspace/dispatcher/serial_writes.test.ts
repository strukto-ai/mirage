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

import { yieldBytes } from '../../io/stream.ts'
import { describe, expect, it, vi } from 'vitest'
import { materialize, OpReport, type ByteSource } from '../../io/types.ts'
import { record, startOp } from '../../observe/context.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { SPOOL_MEMORY_LIMIT } from '../../io/constants.ts'
import type { DispatchFn } from '../../runtime/types.ts'
import { MountMode, PathSpec } from '../../types.ts'
import { Workspace } from '../workspace/workspace.ts'
import { WriteSettler } from './settle.ts'
import { StalledWriteRAM } from '../../../tests/workspace/fixtures/dispatched.ts'

const ENC = new TextEncoder()

const DEC = new TextDecoder()

it.each([
  [null, 'new'],
  [2, null],
])('keeps what a streamed write sent within drain budget %s', async (budget, kept) => {
  const destination = new StreamWritingRAM()
  const ws = new Workspace({ '/dst': destination }, { cache: {}, mode: MountMode.WRITE })
  ws.cache.maxDrainBytes = budget
  const tokens: (string | null)[] = []
  const original = destination.write.bind(destination)
  vi.spyOn(destination, 'write').mockImplementation(async (path, data) => {
    if (data instanceof Uint8Array) return original(path, data)
    tokens.push((await ws.cache.fingerprints([path.virtual]))[0] ?? null)
    expect(await ws.cache.exists(path.virtual)).toBe(false)
    await original(path, data)
    record('write', path.virtual, destination.name, 3, startOp(), { fingerprint: 'v2' })
  })
  try {
    await ws.vfs.write('/dst/f', 'old')
    await ws.cache.set('/dst/f', new TextEncoder().encode('old'), { fingerprint: 'v1' })
    const reused = async function* (): AsyncIterable<Uint8Array> {
      const buffer = new Uint8Array(1)
      for (const byte of new TextEncoder().encode('new')) {
        await Promise.resolve()
        buffer[0] = byte
        yield buffer
      }
    }
    await ws.vfs.write('/dst/f', reused())
    expect(tokens).toEqual(['v1'])
    const cached = await ws.cache.get('/dst/f')
    expect(cached === null ? null : new TextDecoder().decode(cached)).toBe(kept)
    expect((await ws.cache.fingerprints(['/dst/f']))[0]).toBe('v2')
  } finally {
    await ws.close()
  }
})

/** Use the mount's pwrite fallback and yield before replacing the file. */
class RewrittenRAM extends RAMVFS {
  override supports(name: string): boolean {
    return name !== 'pwrite' && super.supports(name)
  }

  override async write(path: PathSpec, data: ByteSource): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0))
    await super.write(path, data)
  }
}

it.each([
  ['a native', () => new RAMVFS()],
  ['a rewritten', () => new RewrittenRAM()],
])('lets %s streamed pwrite name go while its source waits', async (_, store) => {
  const ws = new Workspace({ '/d/': store() }, { mode: MountMode.WRITE })
  try {
    await ws.vfs.write('/d/f', '0123456789')
    const source = async function* (): AsyncIterable<Uint8Array> {
      yield ENC.encode('AB')
      await ws.vfs.append('/d/f', ENC.encode('tail'))
      yield ENC.encode('CD')
    }
    await ws.vfs.pwrite('/d/f', source(), 2)
    expect(new TextDecoder().decode(await ws.vfs.read('/d/f'))).toBe('01ABCD6789tail')
  } finally {
    await ws.close()
  }
})

it('keeps no copy from before an empty streamed append waited', async () => {
  const ws = new Workspace({ '/dst': new StreamWritingRAM() }, { mode: MountMode.WRITE })
  let asked = (): void => undefined
  let done = (): void => undefined
  const waiting = new Promise<void>((resolve) => (asked = resolve))
  const ended = new Promise<void>((resolve) => (done = resolve))
  const quiet: AsyncIterableIterator<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return this
    },
    async next() {
      asked()
      await ended
      return { done: true, value: undefined }
    },
  }
  try {
    await ws.vfs.write('/dst/f', 'old')
    await ws.cache.set('/dst/f', new TextEncoder().encode('old'), { fingerprint: 'v1' })
    const pending = ws.vfs.append('/dst/f', quiet)
    await waiting
    await ws.vfs.append('/dst/f', new TextEncoder().encode('new'))
    done()
    await pending
    const cached = await ws.cache.get('/dst/f')
    expect(cached === null ? null : new TextDecoder().decode(cached)).not.toBe('old')
    expect(DEC.decode(await ws.vfs.read('/dst/f'))).toBe('oldnew')
  } finally {
    await ws.close()
  }
})

it.each([
  [MountMode.READ, undefined, { code: 'EROFS' }],
  [MountMode.WRITE, 'missing', { message: 'unknown session: missing' }],
])('closes a refused upload without pulling it (%s, %s)', async (mode, sessionId, decision) => {
  const ws = new Workspace({ '/dst': new RAMVFS() }, { mode })
  let closed = false
  const source: AsyncIterableIterator<Uint8Array> = {
    [Symbol.asyncIterator]() {
      return this
    },
    next() {
      return Promise.reject(new Error('a refused write pulled its input'))
    },
    return() {
      closed = true
      return Promise.resolve({ done: true, value: undefined })
    },
  }
  try {
    await expect(ws.vfs.write('/dst/f', source, sessionId)).rejects.toMatchObject(decision)
    expect(closed).toBe(true)
  } finally {
    await ws.close()
  }
})

it('records the bytes a streamed write sent', async () => {
  const ws = new Workspace({ '/dst': new StreamWritingRAM() }, { mode: MountMode.WRITE })
  try {
    await ws.vfs.write('/dst/f', yieldBytes(new TextEncoder().encode('new')))
    await ws.vfs.append('/dst/f', yieldBytes(new TextEncoder().encode('tail')))
    expect(
      ws.vfs.records
        .filter((r) => r.op === 'write' || r.op === 'append')
        .map((r) => [r.op, r.bytes]),
    ).toEqual([
      ['write', 3],
      ['append', 4],
    ])
  } finally {
    await ws.close()
  }
})

class StreamWritingRAM extends RAMVFS {
  override readonly cachesReads = true
  readonly streamed: [string, string][] = []
  readonly chunkSizes: number[] = []
  fail = false

  override async write(path: PathSpec, data: ByteSource): Promise<void> {
    if (data instanceof Uint8Array) return super.write(path, data)
    this.streamed.push(['write', path.virtual])
    const content: Uint8Array[] = []
    for await (const chunk of data as AsyncIterable<Uint8Array>) {
      this.chunkSizes.push(chunk.length)
      if (this.fail) {
        await super.write(path, chunk)
        throw Object.assign(new Error('write failed after a prefix'), { code: 'EIO' })
      }
      content.push(chunk.slice())
    }
    const combined = new Uint8Array(content.reduce((size, chunk) => size + chunk.length, 0))
    let offset = 0
    for (const chunk of content) {
      combined.set(chunk, offset)
      offset += chunk.length
    }
    await super.write(path, combined)
  }

  override async append(path: PathSpec, data: ByteSource): Promise<void> {
    if (data instanceof Uint8Array) return super.append(path, data)
    this.streamed.push(['append', path.virtual])
    await super.append(path, await materialize(data))
  }
}

describe('native streamed writes', () => {
  it.each([
    ['cat /src/f > /dst/out', '/dst/out', 'a\nb\nc'],
    ['cat /src/f >> /dst/out', '/dst/out', 'a\nb\nc'],
    ['cat /src/f | tee /dst/out', '/dst/out', 'a\nb\nc'],
    ['cp /src/f /dst/out', '/dst/out', 'a\nb\nc'],
    ['split -l 2 /src/f /dst/part', '/dst/partab', 'c'],
    ["sed -n 'w /dst/out' /src/f", '/dst/out', 'a\nb\nc'],
    [`awk '{ print > "/dst/out" }' /src/f`, '/dst/out', 'a\nb\nc\n'],
    ['sort -o /dst/out /src/f', '/dst/out', 'a\nb\nc\n'],
    ['xxd -p /src/f /dst/out', '/dst/out', '610a620a63\n'],
    ['sed -i s/a/A/ /dst/edit', '/dst/edit', 'A\nb\nc'],
  ])('streams %s', async (line, target, expected) => {
    const destination = new StreamWritingRAM()
    const ws = new Workspace(
      { '/src': new RAMVFS(), '/dst': destination },
      { mode: MountMode.WRITE },
    )
    try {
      await ws.vfs.write('/src/f', 'a\nb\nc')
      await ws.vfs.write('/dst/edit', 'a\nb\nc')
      const result = await ws.shell(line)
      expect(result.exitCode, DEC.decode(await materialize(result.stderr))).toBe(0)
      expect(destination.streamed.some(([, path]) => path === target)).toBe(true)
      expect(DEC.decode(await ws.vfs.read(target))).toBe(expected)
      expect(Math.max(0, ...destination.chunkSizes)).toBeLessThanOrEqual(16384)
    } finally {
      await ws.close()
    }
  })

  it.each([
    ['head -n 3 /dst/f >> /dst/f', { '/dst/f': 'a\nb\nca\nb\nc' }],
    ["sed -n -e 'w /dst/a' -e 'w /dst/b' /dst/f", { '/dst/a': 'a\nb\nc', '/dst/b': 'a\nb\nc' }],
  ])('never rereads or reopens its output: %s', async (line, expected) => {
    const destination = new StreamWritingRAM()
    const ws = new Workspace({ '/dst': destination }, { mode: MountMode.WRITE })
    try {
      await ws.vfs.write('/dst/f', 'a\nb\nc')
      const result = await ws.shell(line)
      expect(result.exitCode, DEC.decode(await materialize(result.stderr))).toBe(0)
      for (const [path, data] of Object.entries(expected))
        expect(DEC.decode(await ws.vfs.read(path))).toBe(data)
      const streamed = destination.streamed.map(([, path]) => path)
      expect(streamed).not.toContain('/dst/f')
      for (const path of Object.keys(expected))
        expect(streamed.filter((p) => p === path).length).toBeLessThanOrEqual(1)
    } finally {
      await ws.close()
    }
  })

  it('invalidates a failed write and closes its input', async () => {
    const destination = new StreamWritingRAM()
    const ws = new Workspace({ '/dst': destination }, { mode: MountMode.WRITE })
    let closed = false
    try {
      await ws.vfs.write('/dst/f', 'old')
      expect(DEC.decode(await ws.vfs.read('/dst/f'))).toBe('old')
      destination.fail = true
      async function* source(): AsyncGenerator<Uint8Array> {
        await Promise.resolve()
        try {
          yield new TextEncoder().encode('new')
          yield new TextEncoder().encode('tail')
        } finally {
          closed = true
        }
      }
      await expect(ws.vfs.write('/dst/f', source())).rejects.toThrow('write failed')
      expect(closed).toBe(true)
      expect(await ws.cache.exists('/dst/f')).toBe(false)
      expect(DEC.decode(await ws.vfs.read('/dst/f'))).toBe('new')
    } finally {
      await ws.close()
    }
  })
})

describe('dispatch runs writers to one path one at a time', () => {
  it('lands every offset write on a store that splices', async () => {
    // Four sessions' edits at once: each pwrite reads the file before any
    // writes it back, so without one writer at a time per path every
    // write puts back three bytes the others had just replaced. Mirrors
    // python's test_offset_writes_to_one_path_all_land_on_a_splicing_store.
    const ws = new Workspace({ '/data': new RewrittenRAM() }, { mode: MountMode.WRITE })
    try {
      await ws.dispatch('write', '/data/f', [ENC.encode('0123456789')])
      await Promise.all(
        (
          [
            ['A', 0],
            ['B', 3],
            ['C', 6],
            ['D', 9],
          ] as const
        ).map(([letter, offset]) => ws.dispatch('pwrite', '/data/f', [ENC.encode(letter), offset])),
      )
      expect(DEC.decode((await ws.dispatch('read', '/data/f')) as Uint8Array)).toBe('A12B45C78D')
    } finally {
      await ws.close()
    }
  })
})

/**
 * A RAM mount that fills up: its pwrite refuses past the first window, or
 * with `rewrites` it has no pwrite and its rewrite of the file is refused.
 * Mirrors Python's _FullRAM.
 */
class FullRAM extends RAMVFS {
  constructor(readonly rewrites: boolean) {
    super()
  }

  override supports(name: string): boolean {
    return !(this.rewrites && name === 'pwrite') && super.supports(name)
  }

  override async pwrite(path: PathSpec, data: Uint8Array, offset: number): Promise<void> {
    if (offset >= SPOOL_MEMORY_LIMIT) throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
    await super.pwrite(path, data, offset)
  }

  override write(): Promise<void> {
    return Promise.reject(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }))
  }
}

it.each([
  [false, SPOOL_MEMORY_LIMIT],
  [true, 0],
])('reports what a failed streamed pwrite landed (rewrites: %s)', async (rewrites, landed) => {
  const vfs = new FullRAM(rewrites)
  vfs.store.files.set('/f', new Uint8Array(3 * SPOOL_MEMORY_LIMIT))
  const ws = new Workspace({ '/data': vfs }, { mode: MountMode.WRITE })
  try {
    const report = new OpReport()
    const { dispatcher } = ws as unknown as { dispatcher: { dispatch: DispatchFn } }
    const data = yieldBytes(new Uint8Array(2 * SPOOL_MEMORY_LIMIT))
    await expect(
      dispatcher.dispatch('pwrite', PathSpec.fromStrPath('/data/f'), [data, 0], {}, report),
    ).rejects.toThrow('ENOSPC')
    expect(report.bytes).toBe(landed)
  } finally {
    await ws.close()
  }
})

describe('a whole write keeps its bytes', () => {
  it('as a copy, so the caller can reuse its buffer', async () => {
    class Kept extends RAMVFS {
      override readonly cachesReads = true
    }
    const ws = new Workspace({ '/r': new Kept() }, { cache: {}, mode: MountMode.WRITE })
    try {
      const data = new TextEncoder().encode('sent')
      await ws.vfs.write('/r/f', data)
      data.fill(0)
      expect(await ws.cache.get('/r/f')).toEqual(new TextEncoder().encode('sent'))
    } finally {
      await ws.close()
    }
  })
})

it.each([false, true])(
  'lands a write its line left mid-call, a mount taking its name: %s',
  async (taken) => {
    // The line's abort lands while the store call runs: the call still ends.
    // Its bookkeeping runs while its name is still the mount's that ran it (a
    // rename still moves its links); a name a mount took meanwhile is that
    // mount's, so only the owner-checked `landed` runs.
    const store = new StalledWriteRAM()
    const ws = new Workspace({ '/data': [store, MountMode.WRITE] }, { mode: MountMode.WRITE })
    const settle = vi.spyOn(
      WriteSettler.prototype as unknown as { settleWrite: () => Promise<void> },
      'settleWrite',
    )
    try {
      await ws.shell('echo keep > /data/f')
      store.armed = true
      const controller = new AbortController()
      const writing = ws.shell('echo new > /data/f', { signal: controller.signal })
      await vi.waitFor(() => {
        expect(store.calls).toBe(1)
      })
      settle.mockClear()
      controller.abort()
      await expect(writing).rejects.toMatchObject({ name: 'AbortError' })
      if (taken) ws.addMount('/data/f', new RAMVFS(), MountMode.WRITE)
      store.armed = false
      store.release()
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(settle.mock.calls.length > 0).toBe(!taken)
    } finally {
      settle.mockRestore()
      store.release()
      await ws.close()
    }
  },
)
