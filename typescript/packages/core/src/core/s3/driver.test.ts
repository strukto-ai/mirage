import { bindCaller, currentCaller } from '../../context/session_context.ts'
import { readFileSync } from 'node:fs'
import { ABSENT_WRITE, ANY_WRITE } from '../../cache/types.ts'
import { describe, expect, it, vi } from 'vitest'
import { ConditionLostError } from '../object_store/errors.ts'
import { requireHook } from '../object_store/driver.ts'
import type { S3Config } from '../../vfs/s3/config.ts'
import { LOST_CODES, sdkError } from '../../../tests/core/s3/_test_util.ts'
import type { S3Module, S3Provider } from './types.ts'
import { AWS, CUSTOM, MAX_PARTS, PART_DOUBLING } from './constants.ts'
import { DRIVER } from './driver.ts'
import type { S3Conn } from './types.ts'

class Command {
  constructor(readonly input: Record<string, unknown>) {}
}

describe('S3 metadata timestamps', () => {
  it.each([
    ['2026-09-05T10:55:39.000Z', '2026-09-05T10:55:39Z'],
    ['2026-09-05T10:55:39.123Z', '2026-09-05T10:55:39.123000Z'],
  ])('HEAD and LIST agree with Python for %s', async (input, expected) => {
    const conn: S3Conn = {
      config: { bucket: 'b' } as S3Config,
      provider: AWS,
      mod: { HeadObjectCommand: Command, ListObjectsV2Command: Command } as unknown as S3Module,
      send: () =>
        Promise.resolve({
          ContentLength: 2,
          LastModified: new Date(input),
          Contents: [{ Key: 'a.txt', Size: 2, LastModified: new Date(input) }],
        }),
    }
    expect((await DRIVER.head(conn, 'a.txt'))?.modified).toBe(expected)
    const children = []
    for await (const child of DRIVER.listChildren(conn, '')) children.push(child)
    expect(children).toMatchObject([{ key: 'a.txt', kind: 'f', size: 2, modified: expected }])
    expect(children[0]?.pagePrefix?.('z/')).toBe(false)
  })
})

describe('an S3 listing', () => {
  it.each(['listChildren', 'listSubtree'] as const)(
    'stops %s before the next page when the consumer cancels',
    async (method) => {
      const controller = new AbortController()
      const send = vi
        .fn<S3Conn['send']>()
        .mockResolvedValueOnce({
          Contents: [{ Key: 'a.txt' }],
          IsTruncated: true,
          NextContinuationToken: 'next',
        })
        .mockResolvedValueOnce({ Contents: [{ Key: 'b.txt' }] })
      const conn: S3Conn = {
        config: { bucket: 'b' } as S3Config,
        provider: AWS,
        mod: { ListObjectsV2Command: Command } as unknown as S3Module,
        send,
      }
      const seen: string[] = []
      const listing = bindCaller(
        { ...currentCaller(), fileSignal: controller.signal },
        async () => {
          for await (const entry of DRIVER[method](conn, '')) {
            seen.push(entry.key)
            controller.abort('stop')
          }
        },
      )
      await expect(listing).rejects.toMatchObject({ name: 'AbortError', cause: 'stop' })
      expect(seen).toEqual(['a.txt'])
      expect(send).toHaveBeenCalledTimes(1)
      expect(send.mock.calls[0]?.[1]?.abortSignal).toBe(controller.signal)
    },
  )

  it('preserves the abort reason while a listing request is pending', async () => {
    const controller = new AbortController()
    let started!: () => void
    const sending = new Promise<void>((resolve) => {
      started = resolve
    })
    let finish!: () => void
    const response = new Promise<Record<string, unknown>>((resolve) => {
      finish = () => {
        resolve({})
      }
    })
    const conn: S3Conn = {
      config: { bucket: 'b' } as S3Config,
      provider: AWS,
      mod: { ListObjectsV2Command: Command } as unknown as S3Module,
      send: () => {
        started()
        return response
      },
    }
    const first = bindCaller({ ...currentCaller(), fileSignal: controller.signal }, () =>
      DRIVER.listChildren(conn, '')[Symbol.asyncIterator]().next(),
    )
    await sending
    controller.abort('stop')
    try {
      await expect(first).rejects.toMatchObject({ name: 'AbortError', cause: 'stop' })
    } finally {
      finish()
    }
  })

  it('discards a listing page that resolves after cancellation', async () => {
    const controller = new AbortController()
    const conn: S3Conn = {
      config: { bucket: 'b' } as S3Config,
      provider: AWS,
      mod: { ListObjectsV2Command: Command } as unknown as S3Module,
      send: () => {
        controller.abort()
        return Promise.resolve({ Contents: [{ Key: 'late.txt' }] })
      },
    }
    const first = bindCaller({ ...currentCaller(), fileSignal: controller.signal }, () =>
      DRIVER.listChildren(conn, '')[Symbol.asyncIterator]().next(),
    )
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('merges files and prefixes in raw key order', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        CommonPrefixes: [{ Prefix: 'p/a/' }, { Prefix: 'p/😀/' }],
        Contents: [{ Key: 'p/' }, { Key: 'p/a-1' }, { Key: 'p/b' }, { Key: 'p/\ue000' }],
        IsTruncated: true,
        NextContinuationToken: 'more',
      })
      .mockResolvedValueOnce({ Contents: [{ Key: 'p/😁' }] })
    const conn: S3Conn = {
      config: { bucket: 'b' } as S3Config,
      provider: AWS,
      mod: { ListObjectsV2Command: Command } as unknown as S3Module,
      send,
    }
    const rows = []
    for await (const row of DRIVER.listChildren(conn, 'p/')) rows.push([row.key, row.kind])
    expect(rows).toEqual([
      ['p/', 'marker'],
      ['p/a-1', 'f'],
      ['p/a', 'd'],
      ['p/b', 'f'],
      ['p/\ue000', 'f'],
      ['p/😀', 'd'],
      ['p/😁', 'f'],
    ])
  })

  it('carries the ETag a HEAD stats', async () => {
    const etag = '"9a0364b9e99bb480dd25e1f0284c8555"'
    const conn: S3Conn = {
      config: { bucket: 'b' } as S3Config,
      provider: AWS,
      mod: { HeadObjectCommand: Command, ListObjectsV2Command: Command } as unknown as S3Module,
      send: () =>
        Promise.resolve({
          ContentLength: 7,
          ETag: etag,
          Contents: [{ Key: 'a.txt', Size: 7, ETag: etag }],
        }),
    }
    const head = await DRIVER.head(conn, 'a.txt')
    const children = []
    for await (const child of DRIVER.listChildren(conn, '')) children.push(child)
    const subtree = []
    for await (const row of DRIVER.listSubtree(conn, '')) subtree.push(row)
    expect(children[0]?.fingerprint).toBe(head?.fingerprint)
    expect(subtree[0]?.fingerprint).toBe(head?.fingerprint)
  })
})

function failing(send: (cmd: { input: Record<string, unknown> }) => Promise<never>): S3Conn {
  return {
    config: { bucket: 'b' } as S3Config,
    provider: AWS,
    mod: {
      PutObjectCommand: Command,
      CopyObjectCommand: Command,
      HeadObjectCommand: Command,
    } as unknown as S3Module,
    send: (cmd: unknown) => send(cmd as { input: Record<string, unknown> }),
  }
}

describe('a write carrying If-Match', () => {
  it.each(LOST_CODES.matched.map((c) => [c.name, c] as const))(
    'loses only on its key: %s',
    async (_n, c) => {
      const err = Object.assign(new Error(c.code), {
        name: c.code,
        Code: c.code,
        $metadata: { httpStatusCode: c.status },
      })
      const conn = failing(() => Promise.reject(err))
      const put = DRIVER.putIf?.(conn, 'k', new Uint8Array([1]), { kind: 'match', version: 'v1' })
      if (c.lost) await expect(put).rejects.toBeInstanceOf(ConditionLostError)
      else await expect(put).rejects.toBe(err)
    },
  )
})

describe('a missing pinned revision', () => {
  it.each([
    ['unpinned', null, 'NoSuchKey', true],
    ['pinned NoSuchVersion', 'rev', 'NoSuchVersion', false],
    ['pinned bodiless', 'rev', 'Unknown', false],
    ['pinned missing bucket', 'rev', 'NoSuchBucket', null],
  ] as const)('is no missing file: %s', async (_n, revision, code, missing) => {
    // A pin gone from the store fails the read; only an unpinned 404 is absence.
    const gone = Object.assign(new Error(code), {
      name: code,
      $metadata: { httpStatusCode: 404 },
    })
    const conn: S3Conn = {
      config: { bucket: 'b' } as S3Config,
      provider: AWS,
      mod: { GetObjectCommand: Command } as unknown as S3Module,
      send: () => Promise.reject(gone),
    }
    const got = DRIVER.getVersioned?.(conn, 'k', revision)
    if (missing === true) await expect(got).resolves.toBeNull()
    else if (missing === false) await expect(got).rejects.toMatchObject({ code: 'ENOENT' })
    else await expect(got).rejects.toBe(gone)
  })
})

describe('a missing bucket', () => {
  it.each([
    ['by name', { name: 'NoSuchBucket' }],
    ['by Code', { name: 'Unknown', Code: 'NoSuchBucket' }],
  ] as const)('is never a lost condition, %s', async (_how, fields) => {
    const err = Object.assign(new Error('NoSuchBucket'), fields, {
      $metadata: { httpStatusCode: 404 },
    })
    const sent: string[] = []
    const conn = failing((cmd) => {
      sent.push(cmd.input.CopySource ? 'copy' : 'other')
      return Promise.reject(err)
    })
    await expect(
      DRIVER.copyIf?.(conn, 'src', 'dst', { kind: 'match', version: 'v1' }),
    ).rejects.toBe(err)
    expect(sent).toEqual(['copy'])
  })
})

describe('a conditioned copy', () => {
  const missing = sdkError('NoSuchKey', 404)
  const probing = (code: string, status: number): S3Conn =>
    failing((cmd) =>
      Promise.reject(cmd.input.CopySource !== undefined ? missing : sdkError(code, status)),
    )

  it('keeps its own error when the source probe fails', async () => {
    // The probe only decides which side a 404 names; it never stands in for it.
    await expect(
      DRIVER.copyIf?.(probing('AccessDenied', 403), 'src', 'dst', { kind: 'match', version: 'v1' }),
    ).rejects.toBe(missing)
  })

  it('copies nothing when the source is gone', async () => {
    await expect(
      DRIVER.copyIf?.(probing('NotFound', 404), 'src', 'dst', { kind: 'match', version: 'v1' }),
    ).resolves.toBe(false)
  })
})

class HeadObject extends Command {}
class CopyObject extends Command {}
class DeleteObject extends Command {}

describe('a move', () => {
  it('is ENOENT when its source vanishes before the copy', async () => {
    const sent: Command[] = []
    const conn: S3Conn = {
      config: { bucket: 'b' } as S3Config,
      provider: AWS,
      mod: {
        HeadObjectCommand: HeadObject,
        CopyObjectCommand: CopyObject,
        DeleteObjectCommand: DeleteObject,
      } as unknown as S3Module,
      async send(raw) {
        await Promise.resolve()
        const cmd = raw as Command
        sent.push(cmd)
        if (cmd instanceof CopyObject) throw sdkError('NoSuchKey', 404)
        return {}
      },
    }
    await expect(DRIVER.moveFile?.(conn, 'src', 'dst')).rejects.toMatchObject({ code: 'ENOENT' })
    expect(sent.some((cmd) => cmd instanceof DeleteObject)).toBe(false)
  })
})

class CreateMultipart extends Command {}
class UploadPart extends Command {}
class CompleteMultipart extends Command {}
class AbortMultipart extends Command {}

function uploadConnection(sent: Command[], failure?: string): S3Conn {
  return {
    config: { bucket: 'b' } as S3Config,
    provider: AWS,
    mod: {
      PutObjectCommand: Command,
      CreateMultipartUploadCommand: CreateMultipart,
      UploadPartCommand: UploadPart,
      CompleteMultipartUploadCommand: CompleteMultipart,
      AbortMultipartUploadCommand: AbortMultipart,
    } as unknown as S3Module,
    async send(raw) {
      await Promise.resolve()
      const cmd = raw as Command
      sent.push(cmd)
      if (cmd instanceof UploadPart && failure === 'part') throw new Error('upload failed')
      if (cmd instanceof CompleteMultipart && failure === 'condition')
        throw sdkError('PreconditionFailed', 412)
      if (cmd instanceof CreateMultipart) return { UploadId: 'upload' }
      return { ETag: '"etag"' }
    },
  }
}

describe('streamed uploads', () => {
  it.each([0, 13, 8 * 1024 * 1024, 8 * 1024 * 1024 + 37])(
    'bounds parts and preserves conditions for %s bytes',
    async (size) => {
      const sent: Command[] = []
      let closed = false
      async function* source(): AsyncGenerator<Uint8Array> {
        await Promise.resolve()
        try {
          for (let offset = 0; offset < size; offset += 65536)
            yield new Uint8Array(Math.min(65536, size - offset))
        } finally {
          closed = true
        }
      }
      const result = await DRIVER.putStream?.(uploadConnection(sent), 'k', source(), {
        kind: 'match',
        version: 'old',
      })
      expect(result?.size).toBe(size)
      expect(closed).toBe(true)
      if (size < 8 * 1024 * 1024) {
        expect(sent).toHaveLength(1)
        expect(sent[0]?.input.IfMatch).toBe('"old"')
        expect((sent[0]?.input.Body as Uint8Array).length).toBe(size)
      } else {
        const sizes = sent
          .filter((c) => c instanceof UploadPart)
          .map((c) => (c.input.Body as Uint8Array).length)
        expect(sizes).toEqual(size % (8 * 1024 * 1024) ? [8 * 1024 * 1024, 37] : [8 * 1024 * 1024])
        expect(sent.find((c) => c instanceof CompleteMultipart)?.input.IfMatch).toBe('"old"')
      }
      expect(sent.some((c) => c instanceof AbortMultipart)).toBe(false)
    },
  )

  it('sends each part as its bytes stood when it went', async () => {
    const base = uploadConnection([])
    const bodies: Uint8Array[] = []
    const conn: S3Conn = {
      ...base,
      async send(raw) {
        if (raw instanceof UploadPart) bodies.push((raw.input.Body as Uint8Array).slice())
        return base.send(raw)
      },
    }
    const part = 8 * 1024 * 1024
    const data = Uint8Array.from({ length: 2 * part + 37 }, (_, i) => i % 251)
    async function* source(): AsyncGenerator<Uint8Array> {
      await Promise.resolve()
      for (let offset = 0; offset < data.length; offset += 65521)
        yield data.slice(offset, offset + 65521)
    }
    await DRIVER.putStream?.(conn, 'k', source(), ANY_WRITE)
    expect(bodies.map((body) => body.length)).toEqual([part, part, 37])
    expect(Buffer.compare(Buffer.concat(bodies), data)).toBe(0)
  })

  /** The sizes of the parts an upload of `size` bytes is sent in, where one starts at 16. */
  async function partSizes(size: number, provider: S3Provider): Promise<number[]> {
    vi.resetModules()
    vi.doMock('./constants.ts', async (original) => ({
      ...(await original<Record<string, unknown>>()),
      PART_SIZE: 16,
    }))
    try {
      const { DRIVER: small } = await import('./driver.ts')
      const sent: Command[] = []
      async function* source(): AsyncGenerator<Uint8Array> {
        await Promise.resolve()
        for (let offset = 0; offset < size; offset += 16)
          yield new Uint8Array(Math.min(16, size - offset))
      }
      const conn = { ...uploadConnection(sent), provider }
      const result = await small.putStream?.(conn, 'k', source(), ANY_WRITE)
      expect(result?.size).toBe(size)
      return sent
        .filter((c) => c instanceof UploadPart)
        .map((c) => (c.input.Body as Uint8Array).length)
    } finally {
      vi.doUnmock('./constants.ts')
      vi.resetModules()
    }
  }

  it('doubles its parts past the part cap', async () => {
    const size = MAX_PARTS * 16 + 1
    const sizes = await partSizes(size, AWS)
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(size)
    expect(sizes.slice(0, 2 * PART_DOUBLING)).toEqual([
      ...Array<number>(PART_DOUBLING).fill(16),
      ...Array<number>(PART_DOUBLING).fill(32),
    ])
    expect(sizes.length).toBeLessThan(MAX_PARTS)
  })

  it('keeps its parts one size for a provider that wants them equal', async () => {
    const sizes = await partSizes(2 * PART_DOUBLING * 16 + 1, { equalParts: true })
    expect(sizes).toEqual([...Array<number>(2 * PART_DOUBLING).fill(16), 1])
  })

  it.each(['source', 'part', 'condition', 'cancel'])('aborts after %s failure', async (failure) => {
    const sent: Command[] = []
    let closed = false
    async function* source(): AsyncGenerator<Uint8Array> {
      await Promise.resolve()
      try {
        yield new Uint8Array(8 * 1024 * 1024)
        if (failure === 'source') throw new Error('read failed')
        if (failure === 'cancel') throw new DOMException('Cancelled', 'AbortError')
      } finally {
        closed = true
      }
    }
    await expect(
      DRIVER.putStream?.(uploadConnection(sent, failure), 'k', source(), {
        kind: 'match',
        version: 'old',
      }),
    ).rejects.toBeInstanceOf(Error)
    const aborted = sent.filter((c) => c instanceof AbortMultipart)
    expect(aborted.map((c) => c.input)).toEqual([{ Bucket: 'b', Key: 'k', UploadId: 'upload' }])
    expect(closed).toBe(true)
  })
})

it.each(['presigned', 'custom'])('keeps %s uploads on the single-PUT fallback', async (kind) => {
  const sent: Command[] = []
  const base = uploadConnection(sent)
  const presigned: S3Config = {
    ...base.config,
    presignedUrlProvider: () => Promise.resolve('https://store.invalid/object'),
  }
  const data = new Uint8Array(8 * 1024 * 1024)
  const result = await DRIVER.putStream?.(
    { ...base, ...(kind === 'presigned' ? { config: presigned } : { provider: CUSTOM }) },
    'k',
    data,
    kind === 'presigned' ? { kind: 'any' } : { kind: 'match', version: 'old' },
  )
  expect(result?.size).toBe(data.length)
  expect(sent).toHaveLength(1)
  expect(sent[0]?.constructor).toBe(Command)
  if (kind === 'custom') expect(sent[0]?.input.IfMatch).toBe('"old"')
})

it.each([13, 8 * 1024 * 1024 + 37])(
  'conditions the final streamed creation for %s bytes',
  async (size) => {
    const sent: Command[] = []
    const body = new Uint8Array(size)
    const result = await DRIVER.putStream?.(uploadConnection(sent), 'k', body, ABSENT_WRITE)
    expect(result?.size).toBe(size)
    expect(sent.at(-1)?.input.IfNoneMatch).toBe('*')
    expect(sent.at(-1)?.input.IfMatch).toBeUndefined()
  },
)

it('refuses protected presigned uploads before sending a request', async () => {
  const sent: Command[] = []
  const base = uploadConnection(sent)
  const conn = {
    ...base,
    config: {
      ...base.config,
      presignedUrlProvider: () => Promise.resolve('https://store.invalid/object'),
    },
  }
  await expect(
    DRIVER.putStream?.(conn, 'k', new Uint8Array([1]), ABSENT_WRITE),
  ).rejects.toMatchObject({ code: 'ENOTSUP' })
  expect(sent).toEqual([])
})

interface MoveRecoveryCase {
  name: string
  initial?: string
  replacement?: string
  cleanup_code?: string
  source_code?: string
  no_etag?: boolean
  etag?: string
  version?: string
  retries?: number
  copy_retries?: number
  recovered: boolean
  destination: string | null
  deletes: number
}

const MOVE_RECOVERY = JSON.parse(
  readFileSync(
    new URL('../../../../../../integ/fixtures/write/move_recovery.json', import.meta.url),
    'utf8',
  ),
) as { cases: MoveRecoveryCase[] }

class MoveHead {
  constructor(readonly input: Record<string, unknown>) {}
}
class MoveCopy {
  constructor(readonly input: Record<string, unknown>) {}
}
class MoveDelete {
  constructor(readonly input: Record<string, unknown>) {}
}

describe('a failed move compensates only its copy', () => {
  it.each(MOVE_RECOVERY.cases)('$name', async (c) => {
    const objects = new Map([['src', 'source']])
    if (c.initial !== undefined) objects.set('dst', c.initial)
    const calls: Record<string, unknown>[] = []
    const conn: S3Conn = {
      config: { bucket: 'b' } as S3Config,
      provider: AWS,
      mod: {
        HeadObjectCommand: MoveHead,
        CopyObjectCommand: MoveCopy,
        DeleteObjectCommand: MoveDelete,
      } as unknown as S3Module,
      send(cmd: unknown): Promise<Record<string, unknown>> {
        const { input } = cmd as MoveHead
        if (cmd instanceof MoveHead) {
          const value = objects.get(input.Key as string)
          if (value === undefined) return Promise.reject(sdkError('NoSuchKey', 404))
          return Promise.resolve({
            ContentLength: 6,
            LastModified: new Date('2026-01-01'),
            ETag: `"${value}"`,
          })
        }
        if (cmd instanceof MoveCopy) {
          expect(input.CopySourceIfMatch).toBe('"source"')
          if (c.initial === undefined) expect(input.IfNoneMatch).toBe('*')
          objects.set('dst', 'copy')
          return Promise.resolve({
            CopyObjectResult: c.no_etag === true ? {} : { ETag: c.etag ?? '"copy"' },
            $metadata: { attempts: (c.copy_retries ?? 0) + 1 },
            ...(c.version !== undefined ? { VersionId: c.version } : {}),
          })
        }
        calls.push(input)
        if (input.Key === 'src') {
          const code = c.source_code ?? 'PreconditionFailed'
          if (code === 'NoSuchKey') objects.delete('src')
          else objects.set('src', 'new-source')
          const err = sdkError(
            code,
            code === 'NoSuchKey'
              ? 404
              : code === 'ConditionalRequestConflict'
                ? 409
                : code === 'AccessDenied'
                  ? 403
                  : 412,
          )
          Object.assign(err, {
            $metadata: {
              httpStatusCode:
                code === 'NoSuchKey'
                  ? 404
                  : code === 'ConditionalRequestConflict'
                    ? 409
                    : code === 'AccessDenied'
                      ? 403
                      : 412,
              attempts: (c.retries ?? 0) + 1,
            },
          })
          return Promise.reject(err)
        }
        if (c.replacement !== undefined) objects.set('dst', c.replacement)
        if (c.cleanup_code !== undefined) {
          if (c.cleanup_code === 'NoSuchKey') objects.delete('dst')
          return Promise.reject(
            sdkError(
              c.cleanup_code,
              c.cleanup_code === 'NoSuchKey'
                ? 404
                : c.cleanup_code === 'PreconditionFailed'
                  ? 412
                  : 403,
            ),
          )
        }
        if (c.version !== undefined) {
          expect(input.VersionId).toBe(c.version)
          expect(input.IfMatch).toBeUndefined()
          if (objects.get('dst') === 'copy') {
            if (c.initial === undefined) objects.delete('dst')
            else objects.set('dst', c.copy_retries === undefined ? c.initial : 'copy')
          }
        } else {
          expect(input.IfMatch).toBe('"copy"')
          objects.delete('dst')
        }
        return Promise.resolve({})
      },
    }
    let refusal: (ConditionLostError & { recovered: boolean; recoveryError: unknown }) | undefined
    try {
      await requireHook(DRIVER.moveFileIf)(conn, 'src', 'dst', ANY_WRITE, 'source')
    } catch (err) {
      if (c.source_code !== 'AccessDenied') expect(err).toBeInstanceOf(ConditionLostError)
      refusal = err as typeof refusal
    }
    expect(refusal).toBeDefined()
    expect(objects.get('dst') ?? null).toBe(c.destination)
    expect(calls).toHaveLength(c.deletes)
    expect(refusal?.recovered).toBe(c.recovered)
    if (c.cleanup_code !== undefined && !c.recovered) expect(refusal?.recoveryError).toBeTruthy()
  })
})

it('compensates cancellation after a confirmed copy before source deletion', async () => {
  const controller = new AbortController()
  const deleted: string[] = []
  const conn: S3Conn = {
    config: { bucket: 'b' } as S3Config,
    provider: AWS,
    mod: { CopyObjectCommand: MoveCopy, DeleteObjectCommand: MoveDelete } as unknown as S3Module,
    send(cmd: unknown) {
      if (cmd instanceof MoveCopy) {
        controller.abort()
        return Promise.resolve({ CopyObjectResult: { ETag: '"copy"' } })
      }
      deleted.push((cmd as MoveDelete).input.Key as string)
      return Promise.resolve({})
    },
  }
  await expect(
    bindCaller({ ...currentCaller(), stop: controller }, () =>
      requireHook(DRIVER.moveFileIf)(conn, 'src', 'dst', ABSENT_WRITE, 'source'),
    ),
  ).rejects.toMatchObject({ name: 'AbortError' })
  expect(deleted).toEqual(['dst'])
})

it('does not require new destination read permissions for a move', async () => {
  const sent: Record<string, unknown>[] = []
  const conn: S3Conn = {
    config: { bucket: 'b' } as S3Config,
    provider: AWS,
    mod: {
      HeadObjectCommand: MoveHead,
      CopyObjectCommand: MoveCopy,
      DeleteObjectCommand: MoveDelete,
    } as unknown as S3Module,
    send(cmd: unknown) {
      if (cmd instanceof MoveHead) return Promise.reject(sdkError('AccessDenied', 403))
      sent.push((cmd as MoveCopy).input)
      return Promise.resolve(
        cmd instanceof MoveCopy ? { CopyObjectResult: { ETag: '"copy"' } } : {},
      )
    },
  }
  await expect(
    requireHook(DRIVER.moveFileIf)(conn, 'src', 'dst', ANY_WRITE, 'source'),
  ).resolves.toBe(true)
  expect(sent[0]?.IfNoneMatch).toBeUndefined()
  expect(sent[1]?.Key).toBe('src')
})

it('keeps the abort result when cancellation arrives during compensation', async () => {
  const controller = new AbortController()
  let release!: () => void
  let started!: () => void
  const cleanupStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  const objects = new Map([
    ['src', 'new-source'],
    ['dst', 'copy'],
  ])
  const conn: S3Conn = {
    config: { bucket: 'b' } as S3Config,
    provider: AWS,
    mod: { CopyObjectCommand: MoveCopy, DeleteObjectCommand: MoveDelete } as unknown as S3Module,
    send(cmd: unknown) {
      if (cmd instanceof MoveCopy) return Promise.resolve({ CopyObjectResult: { ETag: '"copy"' } })
      if ((cmd as MoveDelete).input.Key === 'src')
        return Promise.reject(sdkError('PreconditionFailed', 412))
      started()
      return new Promise<Record<string, unknown>>((resolve) => {
        release = () => {
          objects.delete('dst')
          resolve({})
        }
      })
    },
  }
  const move = bindCaller({ ...currentCaller(), stop: controller }, () =>
    requireHook(DRIVER.moveFileIf)(conn, 'src', 'dst', ABSENT_WRITE, 'source'),
  )
  const rejected = expect(move).rejects.toMatchObject({ name: 'AbortError' })
  await cleanupStarted
  controller.abort()
  release()
  await rejected
  expect(Object.fromEntries(objects)).toEqual({ src: 'new-source' })
})

it('bounds an unknown source delete and reports partial completion on cancellation', async () => {
  const controller = new AbortController()
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  let started!: () => void
  const deletionStarted = new Promise<void>((resolve) => {
    started = resolve
  })
  const deleted: string[] = []
  const conn: S3Conn = {
    config: { bucket: 'b' } as S3Config,
    provider: AWS,
    mod: { CopyObjectCommand: MoveCopy, DeleteObjectCommand: MoveDelete } as unknown as S3Module,
    send(cmd: unknown, options?: { abortSignal?: AbortSignal }) {
      if (cmd instanceof MoveCopy) return Promise.resolve({ CopyObjectResult: { ETag: '"copy"' } })
      deleted.push((cmd as MoveDelete).input.Key as string)
      started()
      return new Promise<Record<string, unknown>>((_resolve, reject) => {
        options?.abortSignal?.addEventListener(
          'abort',
          () => {
            reject(new DOMException('stopped', 'AbortError'))
          },
          { once: true },
        )
      })
    },
  }
  try {
    const move = bindCaller({ ...currentCaller(), stop: controller }, () =>
      requireHook(DRIVER.moveFileIf)(conn, 'src', 'dst', ABSENT_WRITE, 'source'),
    )
    const rejected = expect(move).rejects.toMatchObject({ name: 'AbortError' })
    await deletionStarted
    controller.abort()
    await rejected
    expect(deleted).toEqual(['src'])
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('source deletion outcome unknown'))
  } finally {
    warning.mockRestore()
  }
})

it.each(['refused', 'committed'])(
  'joins a source delete that %s during cancellation',
  async (outcome) => {
    const controller = new AbortController()
    let started!: () => void
    let finish!: () => void
    const pending = new Promise<void>((resolve) => {
      started = resolve
    })
    const objects = new Map([['src', 'original']])
    const deleted: string[] = []
    const conn: S3Conn = {
      config: { bucket: 'b' } as S3Config,
      provider: AWS,
      mod: { CopyObjectCommand: MoveCopy, DeleteObjectCommand: MoveDelete } as unknown as S3Module,
      send(cmd: unknown) {
        if (cmd instanceof MoveCopy) {
          objects.set('dst', 'original')
          return Promise.resolve({ CopyObjectResult: { ETag: '"copy"' } })
        }
        const key = (cmd as MoveDelete).input.Key as string
        deleted.push(key)
        if (key === 'dst') {
          objects.delete('dst')
          return Promise.resolve({})
        }
        if (outcome === 'committed') objects.delete('src')
        else objects.set('src', 'new-source')
        started()
        return new Promise<Record<string, unknown>>((resolve, reject) => {
          finish = () => {
            if (outcome === 'committed') resolve({})
            else reject(sdkError('PreconditionFailed', 412))
          }
        })
      },
    }
    const move = bindCaller({ ...currentCaller(), stop: controller }, () =>
      requireHook(DRIVER.moveFileIf)(conn, 'src', 'dst', ABSENT_WRITE, 'source'),
    )
    const rejected = expect(move).rejects.toMatchObject({ name: 'AbortError' })
    await pending
    controller.abort()
    finish()
    await rejected
    expect(deleted).toEqual(outcome === 'committed' ? ['src'] : ['src', 'dst'])
    expect(Object.fromEntries(objects)).toEqual(
      outcome === 'committed' ? { dst: 'original' } : { src: 'new-source' },
    )
  },
)

it('competing destination creation names the destination', async () => {
  let heads = 0
  const conn: S3Conn = {
    config: { bucket: 'b' } as S3Config,
    provider: AWS,
    mod: { HeadObjectCommand: MoveHead, CopyObjectCommand: MoveCopy } as unknown as S3Module,
    send(cmd: unknown): Promise<Record<string, unknown>> {
      if (cmd instanceof MoveHead) {
        if (heads++ === 0) return Promise.reject(sdkError('NoSuchKey', 404))
        return Promise.resolve({
          ContentLength: 6,
          LastModified: new Date('2026-01-01'),
          ETag: '"theirs"',
        })
      }
      expect(cmd).toBeInstanceOf(MoveCopy)
      return Promise.reject(sdkError('PreconditionFailed', 412))
    },
  }
  await expect(
    requireHook(DRIVER.moveFileIf)(conn, 'src', 'dst', { kind: 'any' }, 'source'),
  ).rejects.toMatchObject({ keys: ['dst'], gone: false })
})
