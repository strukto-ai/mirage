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

import { chunks } from '../../io/cooperative.ts'
import { MEMORY_LIMIT } from '../../io/spool.ts'
import { closeQuietly, OutputStream } from '../../io/stream.ts'
import { IOResult, materialize, type ByteSource } from '../../io/types.ts'
import { FileDescription } from '../../shell/descriptors.ts'
import type { DispatchFn } from '../../runtime/types.ts'
import { FileStat, FileType, PathSpec } from '../../types.ts'
import { SessionState } from '../session/session.ts'
import { createFile, openedStat, writeDescription } from './create.ts'

const SCOPE = new PathSpec({ virtual: '/data/f', directory: '/data/', vfsPath: '' })

class FakeDispatch {
  readonly calls: [string, Record<string, unknown>][] = []

  constructor(private readonly exists: boolean) {}

  readonly fn: DispatchFn = async (op, _path, _args, kwargs) => {
    this.calls.push([op, kwargs ?? {}])
    await Promise.resolve()
    if (op === 'stat' && !this.exists) {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' })
    }
    return [null, new IOResult()]
  }

  ops(): string[] {
    return this.calls.map(([op]) => op)
  }
}

function sessionWithUmask(umask: number): SessionState {
  const session = new SessionState({ sessionId: 's' })
  session.umask = umask
  return session
}

// Both `echo x > f` and `exec > f` route here, so the mode a fresh file
// gets is decided once: 0666 masked by the session's umask, and left
// alone under the default mask because a fresh file already reads 644.
describe('createFile', () => {
  it('never probes or sets a mode under the default umask', async () => {
    const d = new FakeDispatch(false)
    await createFile(d.fn, new SessionState({ sessionId: 's' }), SCOPE, new Uint8Array(0))
    expect(d.ops()).toEqual(['write'])
  })

  it('gives a created file the masked mode', async () => {
    const d = new FakeDispatch(false)
    await createFile(d.fn, sessionWithUmask(0o077), SCOPE, new Uint8Array(0))
    expect(d.ops()).toEqual(['stat', 'write', 'setattr'])
    expect(d.calls[2]?.[1].mode).toBe(0o600)
  })

  it('leaves an existing file its mode', async () => {
    const d = new FakeDispatch(true)
    await createFile(d.fn, sessionWithUmask(0o077), SCOPE, new Uint8Array(0))
    expect(d.ops()).toEqual(['stat', 'write'])
  })
})

async function* aBlockThenAByte(): AsyncGenerator<Uint8Array> {
  await Promise.resolve()
  yield new Uint8Array(MEMORY_LIMIT)
  yield new Uint8Array(1)
}

describe('writeDescription', () => {
  it('leaves the offset after what landed when a later write fails', async () => {
    const dispatch: DispatchFn = async (op, _path, args, kwargs, report) => {
      if (kwargs?.admit_only === true) return [null, new IOResult()]
      await Promise.resolve()
      if (op === 'stat') {
        return [new FileStat({ name: 'f', size: 1 << 30, type: FileType.FILE }), new IOResult()]
      }
      if (op === 'pwrite') {
        const [parts, offset] = args as [AsyncIterable<Uint8Array>, number]
        expect(offset).toBe(3)
        await materialize(parts)
        if (report !== undefined) report.bytes = MEMORY_LIMIT - 7
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
      }
      return [null, new IOResult()]
    }
    const file = new FileDescription(SCOPE)
    file.opened = true
    file.offset = 3
    await expect(
      writeDescription(dispatch, new SessionState({ sessionId: 's' }), file, aBlockThenAByte()),
    ).rejects.toThrow('ENOSPC')
    expect(file.offset).toBe(3 + MEMORY_LIMIT - 7)
  })

  it.each([
    [0, ['stat', 'write']],
    [5, ['stat', 'pwrite']],
  ])('lands a first write into a file of %i bytes as %j', async (size, ops) => {
    const calls: string[] = []
    const dispatch: DispatchFn = async (op, _path, args, kwargs) => {
      if (kwargs?.admit_only === true) return [null, new IOResult()]
      calls.push(op)
      if (op === 'stat') {
        return [new FileStat({ name: 'f', size, type: FileType.FILE }), new IOResult()]
      }
      if (op === 'write' || op === 'pwrite') await materialize((args as [ByteSource])[0])
      return [null, new IOResult()]
    }
    const file = new FileDescription(SCOPE)
    file.opened = true
    await writeDescription(dispatch, new SessionState({ sessionId: 's' }), file, aBlockThenAByte())
    expect(calls).toEqual(ops)
    expect(file.offset).toBe(MEMORY_LIMIT + 1)
  })

  it('sends a second first write meanwhile through the windows', async () => {
    const ops: string[] = []
    let release = (): void => undefined
    const released = new Promise<void>((resolve) => (release = resolve))
    const dispatch: DispatchFn = async (op, _path, args, kwargs) => {
      if (kwargs?.admit_only === true) return [null, new IOResult()]
      ops.push(op)
      if (op === 'stat') {
        return [new FileStat({ name: 'f', size: 0, type: FileType.FILE }), new IOResult()]
      }
      if (op === 'write') await released
      if (op === 'write' || op === 'pwrite') await materialize((args as [ByteSource])[0])
      return [null, new IOResult()]
    }
    const first = new FileDescription(SCOPE)
    first.opened = true
    const second = new FileDescription(SCOPE)
    second.opened = true
    const session = new SessionState({ sessionId: 's' })
    const writing = writeDescription(dispatch, session, first, aBlockThenAByte())
    while (!ops.includes('write')) await Promise.resolve()
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('second write waited on the first'))
      }, 5000)
    })
    try {
      await Promise.race([
        writeDescription(dispatch, session, second, new Uint8Array([0x61, 0x62])),
        timeout,
      ])
    } finally {
      clearTimeout(timer)
      release()
    }
    await writing
    expect(ops).toEqual(['stat', 'write', 'pwrite'])
    expect([first.offset, second.offset]).toEqual([MEMORY_LIMIT + 1, 2])
  })

  it('leaves the offset at what landed when a first write fails', async () => {
    let landed = 0
    const dispatch: DispatchFn = async (op, _path, args, kwargs) => {
      if (kwargs?.admit_only === true) return [null, new IOResult()]
      if (op === 'stat') {
        return [new FileStat({ name: 'f', size: landed, type: FileType.FILE }), new IOResult()]
      }
      if (op === 'write') {
        for await (const part of chunks((args as [ByteSource])[0])) {
          landed += part.byteLength
          throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
        }
      }
      return [null, new IOResult()]
    }
    const file = new FileDescription(SCOPE)
    file.opened = true
    await expect(
      writeDescription(dispatch, new SessionState({ sessionId: 's' }), file, aBlockThenAByte()),
    ).rejects.toThrow('ENOSPC')
    expect(landed).toBeGreaterThan(0)
    expect(file.offset).toBe(landed)
  })
})

async function* endless(): AsyncGenerator<Uint8Array> {
  for (;;) {
    await Promise.resolve()
    yield new Uint8Array([0x61])
  }
}

/** A store that refuses every write and append without reading it. */
const refusingDispatch: DispatchFn = async (op, _path, args, kwargs) => {
  if ((op === 'write' || op === 'append') && kwargs?.admit_only !== true) {
    await closeQuietly((args as [ByteSource])[0])
    throw Object.assign(new Error('EACCES'), { code: 'EACCES' })
  }
  return [null, new IOResult()]
}

describe('a write refused unread', () => {
  it.each([false, true])('closes what feeds it (append: %s)', async (append) => {
    let closed = 0
    const input = new OutputStream(endless(), () => {
      closed += 1
      return Promise.resolve()
    })
    const file = new FileDescription(SCOPE, append)
    await expect(
      writeDescription(refusingDispatch, new SessionState({ sessionId: 's' }), file, input),
    ).rejects.toThrow('EACCES')
    expect(closed).toBe(1)
  })
})

describe('openedStat', () => {
  it('asks the name the file has until kept', async () => {
    // Mirrors test_an_opened_stat_asks_the_name_the_file_has_until_kept.
    // Opening asks nothing. Each ask stats the name the file has now, which a
    // rename moves. Once kept, every ask gets what was kept, and the file has
    // no name to be read by.
    const asked: string[] = []
    const dispatch: DispatchFn = (op, path) => {
      asked.push(`${op} ${path.virtual}`)
      const stat = new FileStat({ name: 'f', type: FileType.FILE, size: asked.length })
      return Promise.resolve<[unknown, IOResult]>([stat, new IOResult()])
    }
    const fstat = openedStat(dispatch, SCOPE, null)
    expect(asked).toEqual([])
    const first = await fstat()
    fstat.where = PathSpec.fromStrPath('/data/g')
    const named = fstat.named()
    const second = await fstat()
    fstat.keep(second)
    fstat.keep(null)
    const third = await fstat()
    expect(asked).toEqual(['stat /data/f', 'stat /data/g'])
    expect([first?.size, second?.size, third?.size]).toEqual([1, 2, 2])
    expect(named?.virtual).toBe('/data/g')
    expect(fstat.named()).toBeNull()
  })

  it('names the file its links lead to', () => {
    // Mirrors test_an_opened_stat_names_the_file_its_links_lead_to.
    const dispatch: DispatchFn = () => Promise.resolve<[unknown, IOResult]>([null, new IOResult()])
    const link = PathSpec.fromStrPath('/data/link')
    const fstat = openedStat(dispatch, link, (path) => path.replace('/data/link', '/data/real'))
    expect(fstat.where.virtual).toBe('/data/real')
  })

  it('answers null where nothing does', async () => {
    // Mirrors test_an_opened_stat_answers_none_where_nothing_does.
    const dispatch: DispatchFn = () =>
      Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))
    const fstat = openedStat(dispatch, SCOPE, null)
    expect(await fstat()).toBeNull()
  })

  function measured(
    found: FileStat,
    warm = false,
    now: FileStat | null = null,
  ): [DispatchFn, string[]] {
    const asked: string[] = []
    const dispatch: DispatchFn = (op, _path, _args, kwargs) => {
      let answer: unknown = found
      if (kwargs?.warm === true) {
        asked.push('warm')
        answer = warm ? true : null
      } else if (kwargs?.fresh === true) {
        asked.push('fresh')
        answer = now ?? found
      } else {
        asked.push(op)
      }
      return Promise.resolve<[unknown, IOResult]>([answer, new IOResult()])
    }
    return [dispatch, asked]
  }

  it('vouches for a length the backend still gives', async () => {
    // Mirrors test_an_opened_stat_vouches_for_a_length_the_backend_still_gives.
    const [dispatch, asked] = measured(
      new FileStat({ name: 'f', type: FileType.FILE, size: 5, mode: 0o644 }),
    )
    expect(await openedStat(dispatch, SCOPE, null).size()).toBe(5)
    expect(asked).toEqual(['stat', 'warm', 'fresh'])
  })

  it.each([
    [
      'a named pipe a disk stats as a file',
      new FileStat({ name: 'p', type: FileType.FILE, size: 0, mode: 0o644 }),
      false,
      null,
    ],
    [
      'a file the cache holds',
      new FileStat({ name: 'f', type: FileType.FILE, size: 5 }),
      true,
      null,
    ],
    [
      'a listed size older than the file',
      new FileStat({ name: 'f', type: FileType.FILE, size: 5 }),
      false,
      new FileStat({ name: 'f', type: FileType.FILE, size: 8 }),
    ],
    ['a directory', new FileStat({ name: 'd', type: FileType.DIRECTORY }), false, null],
    ['a file of no known size', new FileStat({ name: 'f', type: FileType.FILE }), false, null],
  ])('vouches for no length of %s', async (_what, found, warm, now) => {
    // Mirrors test_an_opened_stat_vouches_for_no_length_it_cannot_trust.
    const [dispatch] = measured(found, warm, now)
    expect(await openedStat(dispatch, SCOPE, null).size()).toBeNull()
  })

  it('vouches for no length once kept', async () => {
    // Mirrors test_an_opened_stat_vouches_for_no_length_once_kept.
    const found = new FileStat({ name: 'f', type: FileType.FILE, size: 5 })
    const [dispatch, asked] = measured(found)
    const fstat = openedStat(dispatch, SCOPE, null)
    fstat.keep(found)
    expect(await fstat.size()).toBeNull()
    expect(asked).toEqual([])
  })
})
