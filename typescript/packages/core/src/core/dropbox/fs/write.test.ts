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

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as ObserveModule from '../../../observe/context.ts'

const H = vi.hoisted(() => ({
  order: [] as string[],
}))

vi.mock('../../../observe/context.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof ObserveModule>()
  return {
    ...actual,
    record: (...args: Parameters<typeof actual.record>) => {
      H.order.push('record')
      actual.record(...args)
    },
  }
})

import { runWithWriteContext, writeCondition } from '../../../cache/context.ts'
import { recordingScope } from '../../../observe/context.ts'
import { PathSpec } from '../../../types.ts'
import type { JsonValue } from '../../../types.ts'
import { DropboxAccount } from '../../../../tests/core/dropbox/account.ts'
import { serve } from '../../../../tests/fixtures/simworld_server.ts'
import { DropboxApiError } from '../client.ts'
import { copy } from './copy.ts'
import { create } from './create.ts'
import { exists } from './exists.ts'
import { mkdir } from './mkdir.ts'
import { rename } from './rename.ts'
import { rmR } from './rm.ts'
import { rmdir } from './rmdir.ts'
import { unlink } from './unlink.ts'
import { replace, write } from './write.ts'

const ENC = new TextEncoder()
const MIB = 1024 * 1024
const UPLOAD_ROUTE = '/2/files/upload'
const METADATA_ROUTE = '/2/files/get_metadata'
const CREATE_ROUTE = '/2/files/create_folder_v2'
const DELETE_ROUTE = '/2/files/delete_v2'

let origin: string
let account: DropboxAccount

// Past the 20 s the fixture gives the fake to start, so a slow start fails
// with the fixture's message, not the hook's.
beforeAll(async () => {
  origin = await serve('dropbox')
}, 30_000)

beforeEach(() => {
  account = new DropboxAccount(origin)
})

afterEach(async () => {
  await account.run.close()
})

function spec(virtual: string): PathSpec {
  return PathSpec.fromStrPath(virtual)
}

function text(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes)
}

describe('dropbox write', () => {
  // A create stores the file only while nothing is at the path: add mode with
  // no renaming, strictly, so the same bytes there clash too (Dropbox's
  // files/upload reference).
  it('uploads a create in add mode', async () => {
    await account.run.recordRequests('dropbox-api-arg')
    await replace(account.accessor(), {
      path: spec('/new.txt'),
      body: ENC.encode('ours'),
      condition: { kind: 'absent' },
    })
    const sent = await account.run.headers('POST', UPLOAD_ROUTE)
    expect(sent).toHaveLength(1)
    const arg = JSON.parse(sent[0]?.['dropbox-api-arg'] ?? '{}') as Record<string, unknown>
    expect([arg.mode, arg.autorename, arg.strict_conflict]).toEqual(['add', false, true])
    expect(text(await account.read('/new.txt'))).toBe('ours')
  })

  // Dropbox answers add mode's clash with a 409 path/conflict: the file
  // another writer made first stays, and the write is stale.
  it('refuses a create another writer beat', async () => {
    await account.run.answerNext('POST', UPLOAD_ROUTE, 409, {
      error_summary: 'path/conflict/file/..',
      error: {},
    })
    await expect(
      replace(account.accessor(), {
        path: spec('/new.txt'),
        body: ENC.encode('ours'),
        condition: { kind: 'absent' },
      }),
    ).rejects.toMatchObject({ code: 'STALE_WRITE' })
    expect(await account.names()).toEqual([])
  })

  it('commits the explicit condition instead of the ambient cached version', async () => {
    const listed = await account.put('/a.txt', ENC.encode('hello'))
    const path = spec('/a.txt')
    async function* body(): AsyncGenerator<Uint8Array> {
      expect(await writeCondition(path, 'put')).toEqual({ kind: 'match', version: 'cached' })
      yield ENC.encode('ours')
    }
    await runWithWriteContext(
      '/',
      {
        vfs: 'dropbox',
        conditions: ['put'],
        readVersion: () => Promise.resolve('cached'),
        readVersions: (paths) => Promise.resolve(paths.map(() => 'cached')),
        drop: () => Promise.resolve(),
        keep: () => Promise.resolve(),
      },
      async () => {
        await replace(account.accessor(), {
          path,
          body: body(),
          condition: { kind: 'match', version: listed.content_hash },
        })
        expect(await writeCondition(path, 'put')).toEqual({ kind: 'match', version: 'cached' })
      },
    )
    expect(text(await account.read('/a.txt'))).toBe('ours')
  })

  // The path's spelling and the check both read the metadata Dropbox gave
  // just before another client's upload landed. The upload names the rev that
  // answer gave, so Dropbox refuses it and keeps the newer bytes.
  it('names the rev it checked', async () => {
    const before = await account.put('/a.txt', ENC.encode('hello'))
    await account.put('/a.txt', ENC.encode('later'))
    await account.run.answerNext('POST', METADATA_ROUTE, 200, before, 2)
    await account.run.recordRequests('dropbox-api-arg')
    await expect(
      replace(account.accessor(), {
        path: spec('/a.txt'),
        body: ENC.encode('ours'),
        condition: { kind: 'match', version: before.content_hash },
      }),
    ).rejects.toMatchObject({ code: 'STALE_WRITE' })
    const sent = await account.run.headers('POST', UPLOAD_ROUTE)
    expect(sent).toHaveLength(1)
    expect((JSON.parse(sent[0]?.['dropbox-api-arg'] ?? '{}') as { mode: unknown }).mode).toEqual({
      '.tag': 'update',
      update: before.rev,
    })
    expect(text(await account.read('/a.txt'))).toBe('later')
  })

  // The name is spelled otherwise there, which refuses the write before its
  // body is read.
  it('closes an already-started body it refuses', async () => {
    const chunk = new Uint8Array([9])
    let closed = false
    const pulled: string[] = []
    async function* source(): AsyncGenerator<Uint8Array> {
      try {
        yield await Promise.resolve(chunk)
        pulled.push('second')
        yield chunk
      } finally {
        closed = true
      }
    }
    const body = source()
    await body.next()
    await account.run.answerNext('POST', METADATA_ROUTE, 200, { '.tag': 'file', name: 'A.txt' })
    await account.run.recordRequests()
    await expect(
      replace(account.accessor(), { path: spec('/a.txt'), body, condition: { kind: 'any' } }),
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect([closed, pulled]).toEqual([true, []])
    expect(await account.run.bodies('POST', UPLOAD_ROUTE)).toEqual([])
  })

  // Twin of test_an_add_upload_onto_a_file_is_a_conflict: Dropbox's
  // files/upload reference: add mode, the default, never overwrites. A file
  // at the path is a conflict (409 path/conflict), the same bytes too under
  // strict_conflict; the same bytes without it answer the file as it is.
  it('answers an add upload onto a file with a conflict', async () => {
    await account.put('/a.txt', ENC.encode('hello'))
    const upload = (data: string, arg: Record<string, JsonValue>): Promise<unknown> =>
      account.run.call('POST', UPLOAD_ROUTE, {
        body: ENC.encode(data),
        headers: {
          'Dropbox-API-Arg': JSON.stringify({ path: '/a.txt', ...arg }),
          'Content-Type': 'application/octet-stream',
        },
      })
    await expect(upload('other', { mode: 'add' })).rejects.toThrow('path/conflict')
    await expect(upload('other', {})).rejects.toThrow('path/conflict')
    await expect(upload('hello', { mode: 'add', strict_conflict: true })).rejects.toThrow(
      'path/conflict',
    )
    expect(await upload('hello', { mode: 'add' })).toMatchObject({ name: 'a.txt' })
    expect(text(await account.read('/a.txt'))).toBe('hello')
  })

  // Past 8 MiB a write goes through an upload session. The fake keeps its
  // bytes between the calls and commits them at finish on the terms
  // files/upload takes, so a create onto a file another writer made is
  // refused there and the file stays.
  it('lands a write past 8 MiB through a session', async () => {
    const path = spec('/big.bin')
    const ours = new Uint8Array(8 * MIB + 7).fill(120)
    ours.set(ENC.encode('abcdefg'), 8 * MIB)
    await account.run.recordRequests()
    await write(account.accessor(), path, ours)
    const sent = await account.run.requests()
    expect(sent.filter((line) => line.includes('upload_session'))).toEqual([
      'POST /2/files/upload_session/start',
      'POST /2/files/upload_session/finish',
    ])
    expect(Buffer.compare(await account.read('/big.bin'), ours)).toBe(0)
    await expect(
      replace(account.accessor(), {
        path,
        body: new Uint8Array(8 * MIB + 1).fill(121),
        condition: { kind: 'absent' },
      }),
    ).rejects.toMatchObject({ code: 'STALE_WRITE' })
    expect(Buffer.compare(await account.read('/big.bin'), ours)).toBe(0)
  })

  // A stream goes out as it is read: once more than a chunk has come, the
  // session is open while the rest is still to come.
  it('opens its session before the stream ends', async () => {
    const seen: string[][] = []
    async function* source(): AsyncGenerator<Uint8Array> {
      for (let i = 0; i < 3; i++) yield new Uint8Array(4 * MIB).fill(120)
      const sent = await account.run.requests()
      seen.push(sent.filter((line) => line.includes('upload_session')))
      yield ENC.encode('tail')
    }
    await account.run.recordRequests()
    await write(account.accessor(), spec('/a'), source())
    expect(seen).toEqual([['POST /2/files/upload_session/start']])
    expect((await account.read('/a')).length).toBe(12 * MIB + 4)
  })

  // A stream that fails midway leaves its session unfinished, so nothing
  // lands at the path.
  it('leaves nothing when its stream fails midway', async () => {
    async function* source(): AsyncGenerator<Uint8Array> {
      yield await Promise.resolve(new Uint8Array(12 * MIB).fill(120))
      throw new Error('the source failed')
    }
    await expect(write(account.accessor(), spec('/a'), source())).rejects.toThrow(
      'the source failed',
    )
    expect(await account.names()).toEqual([])
  })

  // An abort while the source is stuck mid-pull ends the write at once: the
  // read that began closes the source without waiting on that pull.
  it('ends at once when aborted while its source is stuck', async () => {
    const controller = new AbortController()
    async function* source(): AsyncGenerator<Uint8Array> {
      yield await Promise.resolve(new Uint8Array(16).fill(120))
      controller.abort()
      await new Promise(() => undefined)
    }
    await expect(
      write(account.accessor(), spec('/a'), source(), controller.signal),
    ).rejects.toMatchObject({ name: 'AbortError' })
  }, 10_000)

  // A loaded world may hold upload sessions of its own; a new session takes
  // an id none of them has.
  it('opens a session under an id a loaded world does not hold', async () => {
    const held = Array.from({ length: 99 }, (_, n) => ({
      id: `pid_upload_session:${String(n + 1)}`,
    }))
    await account.run.addRows({ dropboxUploadSessions: held })
    const ours = new Uint8Array(8 * MIB + 7).fill(120)
    await write(account.accessor(), spec('/big.bin'), ours)
    expect(Buffer.compare(await account.read('/big.bin'), ours)).toBe(0)
  })

  // append_v2 takes bytes only at the offset the session holds, and none once
  // a close ended its appends; a refused append changes nothing, and finish
  // still commits a closed session.
  it('refuses an append at another offset or after a close', async () => {
    const session = (
      action: string,
      arg: Record<string, JsonValue>,
      data: string,
    ): Promise<unknown> =>
      account.run.call('POST', `/2/files/upload_session/${action}`, {
        body: ENC.encode(data),
        headers: {
          'Dropbox-API-Arg': JSON.stringify(arg),
          'Content-Type': 'application/octet-stream',
        },
      })
    const opened = (await session('start', { close: false }, 'ab')) as { session_id: string }
    const at = { session_id: opened.session_id }
    await expect(
      session('append_v2', { cursor: { ...at, offset: 0 }, close: false }, 'x'),
    ).rejects.toThrow('incorrect_offset')
    await session('append_v2', { cursor: { ...at, offset: 2 }, close: true }, 'cd')
    await expect(
      session('append_v2', { cursor: { ...at, offset: 4 }, close: false }, 'x'),
    ).rejects.toThrow('closed')
    const commit = { path: '/s.txt', mode: 'add', strict_conflict: true }
    await session('finish', { cursor: { ...at, offset: 4 }, commit }, '')
    expect(text(await account.read('/s.txt'))).toBe('abcd')
  })

  it('uploads through the subfolder mount root', async () => {
    await account.mkdir('/Team/data')
    await write(account.accessor('/Team/data'), spec('/note.txt'), new Uint8Array([104]))
    expect(text(await account.read('/Team/data/note.txt'))).toBe('h')
  })

  // Dropbox-API-Arg is a header, so a name past ASCII travels escaped.
  it('writes a path past ASCII', async () => {
    await write(account.accessor(), spec('/你好.txt'), ENC.encode('hi'))
    expect(await account.names()).toEqual(['你好.txt'])
    expect(text(await account.read('/你好.txt'))).toBe('hi')
  })

  it('creates a file of no bytes', async () => {
    await create(account.accessor(), spec('/new.txt'))
    expect(await account.read('/new.txt')).toEqual(new Uint8Array(0))
  })
})

describe('dropbox mkdir', () => {
  it('creates a folder when the parent exists', async () => {
    await mkdir(account.accessor(), spec('/docs'))
    expect(await account.names()).toEqual(['docs'])
  })

  // The create is sent and Dropbox's conflict is the answer: the only
  // lookup is the path spelling check every op makes.
  it('reads a conflict on the create as EEXIST, with no lookup first', async () => {
    await account.mkdir('/docs')
    await account.run.recordRequests()
    await expect(mkdir(account.accessor(), spec('/docs'))).rejects.toMatchObject({ code: 'EEXIST' })
    expect(await account.run.bodies('POST', CREATE_ROUTE)).toEqual([
      expect.objectContaining({ path: '/docs' }),
    ])
  })

  it('is idempotent for an existing dir with parents', async () => {
    await account.mkdir('/docs')
    await account.run.recordRequests()
    await mkdir(account.accessor(), spec('/docs'), true)
    expect(await account.run.bodies('POST', CREATE_ROUTE)).toEqual([])
  })

  it('rejects a missing parent without parents', async () => {
    await account.run.recordRequests()
    await expect(mkdir(account.accessor(), spec('/a/b'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await account.run.bodies('POST', CREATE_ROUTE)).toEqual([])
  })
})

describe('dropbox unlink', () => {
  it('deletes a file', async () => {
    await account.put('/a.txt', ENC.encode('a'))
    await unlink(account.accessor(), spec('/a.txt'))
    expect(await account.names()).toEqual([])
  })

  it('refuses a folder with EISDIR', async () => {
    await account.mkdir('/docs')
    await expect(unlink(account.accessor(), spec('/docs'))).rejects.toMatchObject({
      code: 'EISDIR',
    })
    expect(await account.names()).toEqual(['docs'])
  })

  it('refuses a missing path with ENOENT', async () => {
    await expect(unlink(account.accessor(), spec('/ghost'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
})

describe('dropbox rmdir', () => {
  it('fails ENOTEMPTY instead of recursively deleting', async () => {
    await account.put('/docs/a.txt', ENC.encode('a'))
    await expect(rmdir(account.accessor(), spec('/docs'))).rejects.toMatchObject({
      code: 'ENOTEMPTY',
    })
    expect(await account.names('/docs')).toEqual(['a.txt'])
  })

  it('removes an empty folder', async () => {
    await account.mkdir('/docs')
    await rmdir(account.accessor(), spec('/docs'))
    expect(await account.names()).toEqual([])
  })

  it('refuses a file with ENOTDIR', async () => {
    await account.put('/a.txt', ENC.encode('a'))
    await expect(rmdir(account.accessor(), spec('/a.txt'))).rejects.toMatchObject({
      code: 'ENOTDIR',
    })
  })
})

describe('dropbox rmR', () => {
  it('deletes recursively in one call', async () => {
    await account.put('/docs/sub/a.txt', ENC.encode('a'))
    await account.run.recordRequests()
    await rmR(account.accessor(), spec('/docs'))
    expect(await account.run.bodies('POST', DELETE_ROUTE)).toEqual([{ path: '/docs' }])
    expect(await account.names()).toEqual([])
  })

  it('maps a missing path to ENOENT', async () => {
    await expect(rmR(account.accessor(), spec('/ghost'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('dropbox rename', () => {
  it('replaces an existing destination file like GNU mv', async () => {
    await account.put('/a.txt', ENC.encode('mine'))
    await account.put('/b.txt', ENC.encode('theirs'))
    await rename(account.accessor(), spec('/a.txt'), spec('/b.txt'))
    expect(await account.names()).toEqual(['b.txt'])
    expect(text(await account.read('/b.txt'))).toBe('mine')
  })

  it('replaces an empty dir destination like rename(2)', async () => {
    await account.put('/src/x.txt', ENC.encode('x'))
    await account.mkdir('/dst')
    await rename(account.accessor(), spec('/src'), spec('/dst'))
    expect(await account.names()).toEqual(['dst'])
    expect(await account.names('/dst')).toEqual(['x.txt'])
  })

  it('keeps the error for a non-empty dir destination', async () => {
    await account.mkdir('/src')
    await account.put('/dst/keep.txt', ENC.encode('k'))
    await expect(rename(account.accessor(), spec('/src'), spec('/dst'))).rejects.toBeInstanceOf(
      DropboxApiError,
    )
    expect(await account.names()).toEqual(['dst', 'src'])
    expect(await account.names('/dst')).toEqual(['keep.txt'])
  })

  it('maps a missing source to ENOENT', async () => {
    await expect(rename(account.accessor(), spec('/ghost'), spec('/b'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })
})

describe('dropbox copy', () => {
  it('copies server-side under the mount root', async () => {
    await account.put('/Team/a.txt', ENC.encode('a'))
    await copy(account.accessor('/Team'), spec('/a.txt'), spec('/b.txt'))
    expect(text(await account.read('/Team/b.txt'))).toBe('a')
    expect(await account.names('/Team')).toEqual(['a.txt', 'b.txt'])
  })
})

describe('dropbox exists', () => {
  it('is true for the mount root without an API call', async () => {
    await account.run.recordRequests()
    expect(await exists(account.accessor(), spec('/'))).toBe(true)
    expect(await account.run.requests()).toEqual([])
  })

  it('maps 409 to false', async () => {
    expect(await exists(account.accessor(), spec('/ghost'))).toBe(false)
  })

  it('maps a found path to true', async () => {
    await account.put('/a.txt', ENC.encode('a'))
    expect(await exists(account.accessor(), spec('/a.txt'))).toBe(true)
  })
})

describe('dropbox write records the upload reply', () => {
  beforeEach(() => {
    H.order = []
  })

  // Dropbox's own upload reply with its content_hash replaced by 'h5', a
  // token no local hash produces; or a reply with no body.
  it.each([
    ['agrees', 'h5'],
    ['empty reply', null],
  ])('records the reply token (%s)', async (_name, token) => {
    const reply = await account.put('/other.txt', ENC.encode('hello'))
    await account.run.answerNext(
      'POST',
      UPLOAD_ROUTE,
      200,
      token === null ? null : { ...reply, content_hash: token },
    )
    H.order = []
    const [, records] = await recordingScope(() =>
      write(account.accessor(), spec('/note.txt'), ENC.encode('hello')),
    )
    expect(records.map((r) => [r.op, r.path, r.bytes, r.fingerprint, r.revision])).toEqual([
      ['write', '/note.txt', 5, token, null],
    ])
    // Recorded before the eviction, so the record exists when the cache
    // reacts to the write.
    expect(H.order).toEqual(['record'])
  })
})
