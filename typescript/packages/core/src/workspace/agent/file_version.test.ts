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

import { beforeEach, describe, expect, it } from 'vitest'
import type { Files } from '../files.ts'
import { FileStat, FileType, MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace.ts'
import { READ_BYTES } from './constants.ts'
import { FileVersionTracker, fingerprint } from './file_version.ts'

const DEC = new TextDecoder()

let ws: Workspace

beforeEach(() => {
  ws = new Workspace({ '/': new RAMVFS() }, { mode: MountMode.WRITE })
})

// A mount that transforms bytes on storage, even for raw reads.
function renderingVfs(inner: Workspace): Files {
  const prefix = new TextEncoder().encode('rendered:')
  return Object.assign(Object.create(inner.vfs) as Files, {
    read: async (path: string): Promise<Uint8Array> => {
      const stored = await inner.vfs.read(path, { raw: true })
      return new Uint8Array([...prefix, ...stored])
    },
    write: (path: string, content: string | Uint8Array): Promise<void> =>
      inner.vfs.write(path, content),
    exists: (path: string): Promise<boolean> => inner.vfs.exists(path),
  })
}

// A read seam that holds the reads at the given call indices once they
// fetched their bytes, until the test releases them, so a write can land
// while a read is in flight.
function heldVfs(
  inner: Workspace,
  holdAt: readonly number[],
): {
  vfs: Files
  fetched: Map<number, Promise<void>>
  release: Map<number, () => void>
} {
  const fetched = new Map<number, Promise<void>>()
  const reached = new Map<number, () => void>()
  const release = new Map<number, () => void>()
  const held = new Map<number, Promise<void>>()
  for (const n of holdAt) {
    fetched.set(
      n,
      new Promise<void>((resolve) => {
        reached.set(n, resolve)
      }),
    )
    held.set(
      n,
      new Promise<void>((resolve) => {
        release.set(n, resolve)
      }),
    )
  }
  let reads = 0
  const vfs = Object.assign(Object.create(inner.vfs) as Files, {
    read: async (path: string, options?: { raw?: boolean }): Promise<Uint8Array> => {
      const n = reads++
      const bytes = await inner.vfs.read(path, options)
      const hold = held.get(n)
      if (hold !== undefined) {
        reached.get(n)?.()
        await hold
      }
      return bytes
    },
    write: (path: string, content: string): Promise<void> => inner.vfs.write(path, content),
    exists: (path: string): Promise<boolean> => inner.vfs.exists(path),
  })
  return { vfs, fetched, release }
}

describe('fingerprint', () => {
  it('is the unpadded base64url sha256 the Python tracker stamps', async () => {
    const stamp = await fingerprint(new TextEncoder().encode('hello'))
    expect(stamp).toBe('LPJNul-wow4m6DsqxbninhsWHlwfp0JecwQzYpOLmCQ')
  })
})

describe('FileVersionTracker', () => {
  it('shows and stamps a write that lands while a read of the old bytes is in flight', async () => {
    await ws.vfs.write('/a.txt', 'one')
    const held = heldVfs(ws, [0])
    const tracker = new FileVersionTracker(held.vfs)
    const reading = tracker.read('/a.txt')
    await held.fetched.get(0)
    await tracker.batchWrite([['/a.txt', 'two']])
    held.release.get(0)?.()
    expect(DEC.decode((await reading).data)).toBe('two')
    await tracker.batchWrite([['/a.txt', 'three']])
    expect(DEC.decode(await ws.vfs.read('/a.txt'))).toBe('three')
  })

  it('keeps the shown stamp when writes land during both fetches of a read', async () => {
    await ws.vfs.write('/a.txt', 'one')
    const held = heldVfs(ws, [0, 2])
    const tracker = new FileVersionTracker(held.vfs)
    const reading = tracker.read('/a.txt')
    await held.fetched.get(0)
    await tracker.batchWrite([['/a.txt', 'two']])
    held.release.get(0)?.()
    await held.fetched.get(2)
    await tracker.batchWrite([['/a.txt', 'three']])
    held.release.get(2)?.()
    expect(DEC.decode((await reading).data)).toBe('two')
    await expect(tracker.batchWrite([['/a.txt', 'four']])).rejects.toMatchObject({
      code: 'STALE_WRITE',
    })
    expect(DEC.decode(await ws.vfs.read('/a.txt'))).toBe('three')
  })

  // `ws.vfs`, with `opened` run on each stream it opens.
  function onStream(opened: (found: AsyncIterable<Uint8Array>) => Promise<unknown>): Files {
    const read = async (path: string, options?: { stream?: boolean }): Promise<unknown> => {
      const found: unknown = await ws.vfs.read(path, options as { raw: true })
      return options?.stream === true ? await opened(found as AsyncIterable<Uint8Array>) : found
    }
    return Object.assign(Object.create(ws.vfs) as Files, { read })
  }

  const body = 'line\n'.repeat(READ_BYTES / 4)

  it.each([
    [`one\n${body}`, `two\n${body}`, false],
    ['x'.repeat(READ_BYTES + 1), 'two\n', true],
  ])('shows a write that lands while a long file is read', async (before, after, whole) => {
    await ws.vfs.write('/a.txt', before)
    const landing = [after]
    const tracker: FileVersionTracker = new FileVersionTracker(
      onStream(async (found) => {
        const text = landing.pop()
        if (text !== undefined) await tracker.batchWrite([['/a.txt', text]])
        return found
      }),
    )
    const found = await tracker.readLines('/a.txt', 0, 1)
    expect([DEC.decode(found.data), found.whole]).toEqual(['two\n', whole])
    expect(tracker.readTooLong('/a.txt')).toBe(!whole)
  })

  it('stamps a short file whose size is said to be long', async () => {
    await ws.vfs.write('/a.txt', 'one\ntwo')
    const stat = (): Promise<FileStat> =>
      Promise.resolve(new FileStat({ name: 'a.txt', type: FileType.FILE, size: READ_BYTES + 1 }))
    const tracker = new FileVersionTracker(Object.assign(Object.create(ws.vfs) as Files, { stat }))
    expect((await tracker.readLines('/a.txt', 0, 1)).whole).toBe(false)
    const found = await tracker.readLines('/a.txt', 0, 2)
    expect([DEC.decode(found.data), found.whole]).toEqual(['one\ntwo', true])
    found.markSeen()
    expect([tracker.hasRead('/a.txt'), tracker.readTooLong('/a.txt')]).toEqual([true, false])
  })

  it('ends a read whose sizing was aborted, and reads on past any other failure', async () => {
    await ws.vfs.write('/a.txt', 'one\n')
    const failing = (err: Error): FileVersionTracker =>
      new FileVersionTracker(
        Object.assign(Object.create(ws.vfs) as Files, { stat: () => Promise.reject(err) }),
      )
    const abort = Object.assign(new Error('stopped'), { name: 'AbortError' })
    await expect(failing(abort).readLines('/a.txt', 0, 1)).rejects.toThrow('stopped')
    const found = await failing(new Error('no size')).readLines('/a.txt', 0, 1)
    expect([DEC.decode(found.data), found.whole]).toEqual(['one\n', true])
  })

  it('keeps the stamp when a long read breaks off', async () => {
    await ws.vfs.write('/a.txt', 'one\n')
    const tracker = new FileVersionTracker(
      onStream((found) =>
        Promise.resolve(
          (async function* () {
            for await (const part of found) {
              yield part
              throw new Error('connection reset')
            }
          })(),
        ),
      ),
    )
    ;(await tracker.read('/a.txt')).markSeen()
    await ws.vfs.write('/a.txt', body)
    await expect(tracker.readLines('/a.txt', READ_BYTES, 1)).rejects.toThrow('connection reset')
    expect(tracker.hasRead('/a.txt')).toBe(true)
    await expect(tracker.batchWrite([['/a.txt', 'gone']])).rejects.toMatchObject({
      code: 'STALE_WRITE',
    })
  })

  it('refuses a write once a read beside it found the file too long', async () => {
    await ws.vfs.write('/a.txt', 'one\n')
    const tracker = new FileVersionTracker(ws.vfs)
    ;(await tracker.read('/a.txt')).markSeen()
    await ws.vfs.write('/a.txt', body)
    expect(tracker.hasRead('/a.txt')).toBe(true)
    await tracker.readLines('/a.txt', 0, 1)
    await expect(tracker.batchWrite([['/a.txt', 'gone']])).rejects.toMatchObject({
      code: 'STALE_WRITE',
    })
    await ws.vfs.unlink('/a.txt')
    expect(await tracker.batchWrite([['/a.txt', 'new']])).toEqual([null])
  })

  it('hands back bytes the caller can change without changing the file', async () => {
    const tracker = new FileVersionTracker(ws.vfs)
    await ws.vfs.write('/a.txt', 'one')
    const { data: bytes } = await tracker.read('/a.txt')
    bytes[0] = 0x4f
    expect(DEC.decode(await ws.vfs.read('/a.txt'))).toBe('one')
  })

  it('refuses a write to a file that changed underneath', async () => {
    const tracker = new FileVersionTracker(ws.vfs)
    await ws.vfs.write('/a.txt', 'one')
    const full = await tracker.read('/a.txt')
    full.markSeen()
    await ws.vfs.write('/a.txt', 'moved underneath')
    await expect(tracker.batchWrite([['/a.txt', 'two']])).rejects.toMatchObject({
      code: 'STALE_WRITE',
    })
  })

  it('retains the validated stamp when another edit starts during read-back', async () => {
    await ws.vfs.write('/a.txt', 'one')
    const held = heldVfs(ws, [3])
    const tracker = new FileVersionTracker(held.vfs)
    const full = await tracker.read('/a.txt')
    full.markSeen()
    const edits = new Map<string, string>()
    await tracker.readForEdit('/a.txt', edits)
    const writing = tracker.batchWrite([['/a.txt', 'two']], edits)
    await held.fetched.get(3)
    try {
      await tracker.read('/a.txt')
      expect(await tracker.readForEdit('/a.txt', new Map())).toBe('two')
    } finally {
      held.release.get(3)?.()
    }
    expect(await writing).toEqual([null])
    expect(tracker.hasRead('/a.txt')).toBe(true)
    await tracker.batchWrite([['/a.txt', 'three']])
    expect(DEC.decode(await ws.vfs.read('/a.txt'))).toBe('three')
  })

  it('validates each edit against its own snapshot before writing', async () => {
    const tracker = new FileVersionTracker(ws.vfs)
    await ws.vfs.write('/a.txt', 'one')
    const first = new Map<string, string>()
    const second = new Map<string, string>()
    await tracker.readForEdit('/a.txt', first)
    await ws.vfs.write('/a.txt', 'two')
    await tracker.readForEdit('/a.txt', second)
    await expect(tracker.batchWrite([['/a.txt', 'old']], first)).rejects.toMatchObject({
      code: 'STALE_WRITE',
    })
    expect(DEC.decode(await ws.vfs.read('/a.txt'))).toBe('two')
    await tracker.batchWrite([['/a.txt', 'new']], second)
    await expect(tracker.batchWrite([['/a.txt', 'again']], second)).rejects.toMatchObject({
      code: 'STALE_WRITE',
    })
    expect(DEC.decode(await ws.vfs.read('/a.txt'))).toBe('new')
  })

  it('refuses an overwrite after a first preview', async () => {
    const tracker = new FileVersionTracker(ws.vfs)
    await ws.vfs.write('/a.txt', 'one')
    await tracker.read('/a.txt')
    await expect(tracker.batchWrite([['/a.txt', 'two']])).rejects.toMatchObject({
      code: 'STALE_WRITE',
    })
    expect(DEC.decode(await ws.vfs.read('/a.txt'))).toBe('one')
  })

  it('refuses to recreate a file deleted after a full read', async () => {
    const tracker = new FileVersionTracker(ws.vfs)
    await tracker.batchWrite([['/a.txt', 'one']])
    await ws.vfs.unlink('/a.txt')
    await expect(tracker.batchWrite([['/a.txt', 'two']])).rejects.toMatchObject({
      code: 'STALE_WRITE',
    })
    expect(await ws.vfs.exists('/a.txt')).toBe(false)
  })

  it('keeps the full read stamp when a preview arrives during a batch', async () => {
    const tracker = new FileVersionTracker(ws.vfs)
    await ws.vfs.write('/a.txt', 'a\nold\n')
    const full = await tracker.read('/a.txt')
    full.markSeen()
    expect(tracker.hasRead('/a.txt')).toBe(true)
    await ws.vfs.write('/a.txt', 'a\nnew\n')
    await tracker.read('/a.txt')
    expect(tracker.hasRead('/a.txt')).toBe(false)
    await expect(tracker.batchWrite([['/a.txt', 'overwrite']])).rejects.toMatchObject({
      code: 'STALE_WRITE',
    })
    expect(DEC.decode(await ws.vfs.read('/a.txt'))).toBe('a\nnew\n')
  })

  it('cannot mark a new preview seen when an older full read finishes late', async () => {
    const tracker = new FileVersionTracker(ws.vfs)
    await ws.vfs.write('/a.txt', 'a\nold\n')
    const full = await tracker.read('/a.txt')
    await ws.vfs.write('/a.txt', 'a\nnew\n')
    await tracker.read('/a.txt')
    full.markSeen()
    expect(tracker.hasRead('/a.txt')).toBe(false)
  })

  it('answers each file of a batch when a stamp cannot be read back', async () => {
    // Both files land; the one whose stamp cannot be read back keeps the
    // stamp it had, so its next write is refused until a fresh read.
    // A read of /b.txt that finds `landed` fails.
    let landed: string | null = null
    const vfs = Object.assign(Object.create(ws.vfs) as Files, {
      read: async (path: string, options?: { raw?: boolean }): Promise<Uint8Array> => {
        const data = await ws.vfs.read(path, options)
        if (path === '/b.txt' && DEC.decode(data) === landed) throw new Error('read back failed')
        return data
      },
      exists: (path: string): Promise<boolean> => ws.vfs.exists(path),
    })
    const tracker = new FileVersionTracker(vfs)
    await ws.vfs.write('/b.txt', 'one')
    const full = await tracker.read('/b.txt')
    full.markSeen()
    landed = 'two'
    expect(
      await tracker.batchWrite([
        ['/a.txt', 'a'],
        ['/b.txt', 'two'],
      ]),
    ).toEqual([null, null])
    landed = null
    expect(DEC.decode(await ws.vfs.read('/b.txt'))).toBe('two')
    await expect(tracker.batchWrite([['/b.txt', 'three']])).rejects.toMatchObject({
      code: 'STALE_WRITE',
    })
    await tracker.batchWrite([['/a.txt', 'again']])
    expect(DEC.decode(await ws.vfs.read('/a.txt'))).toBe('again')
  })

  it('allows a write that follows its own write', async () => {
    const tracker = new FileVersionTracker(ws.vfs)
    await ws.vfs.write('/a.txt', 'one')
    const full = await tracker.read('/a.txt')
    full.markSeen()
    await tracker.batchWrite([['/a.txt', 'two']])
    await tracker.batchWrite([['/a.txt', 'three']])
    expect(DEC.decode(await ws.vfs.read('/a.txt'))).toBe('three')
  })

  it('stamps what a later read returns, not the bytes handed in', async () => {
    // Stamping the input would disagree with every later check, which
    // reads it back through the render, and the agent's own next write
    // would be refused as somebody else's change.
    const tracker = new FileVersionTracker(renderingVfs(ws))
    await tracker.batchWrite([['/a.txt', 'one']])
    await tracker.batchWrite([['/a.txt', 'two']])
    expect(DEC.decode(await ws.vfs.read('/a.txt'))).toBe('two')
  })

  it('reads for edit after its own write on a rendering mount', async () => {
    const tracker = new FileVersionTracker(renderingVfs(ws))
    await tracker.batchWrite([['/a.txt', 'one']])
    expect(await tracker.readForEdit('/a.txt', new Map())).toBe('rendered:one')
  })

  it('gives an alias and its target one stamp', async () => {
    // readFile follows the symlink table, so these two spellings are one
    // file. Keyed by spelling, the write below would find no stamp for
    // '/a.txt' and clobber a change the agent never saw.
    const tracker = new FileVersionTracker(ws.vfs)
    await ws.vfs.write('/a.txt', 'one')
    expect((await ws.shell('ln -s /a.txt /alias.txt')).exitCode).toBe(0)
    const full = await tracker.read('/alias.txt')
    full.markSeen()
    await ws.vfs.write('/a.txt', 'moved underneath')
    await expect(tracker.batchWrite([['/a.txt', 'two']])).rejects.toMatchObject({
      code: 'STALE_WRITE',
    })
    expect(DEC.decode(await ws.vfs.read('/a.txt'))).toBe('moved underneath')
  })

  it('sees the target read when the edit arrives through the alias', async () => {
    const tracker = new FileVersionTracker(ws.vfs)
    await ws.vfs.write('/a.txt', 'one')
    expect((await ws.shell('ln -s /a.txt /alias.txt')).exitCode).toBe(0)
    const full = await tracker.read('/a.txt')
    full.markSeen()
    await ws.vfs.write('/a.txt', 'moved underneath')
    await expect(tracker.readForEdit('/alias.txt', new Map())).rejects.toMatchObject({
      code: 'STALE_WRITE',
    })
  })

  it('serves every call unchecked when disabled', async () => {
    const tracker = new FileVersionTracker(ws.vfs, false)
    expect(tracker.hasRead('/a.txt')).toBe(true)
    await ws.vfs.write('/a.txt', 'one')
    const full = await tracker.read('/a.txt')
    full.markSeen()
    await ws.vfs.write('/a.txt', 'moved underneath')
    await tracker.batchWrite([['/a.txt', 'two']])
    expect(DEC.decode(await ws.vfs.read('/a.txt'))).toBe('two')
  })
})
