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

import { createHash } from 'node:crypto'
import { assert, expect, it, vi } from 'vitest'
import * as z from 'zod'
import { ConcurrencyLimiter } from '../../concurrency/limiter.ts'
import { SYNC_PART_BYTES } from '../constants.ts'
import {
  FRAME_BYTES,
  GuestChannelLost,
  GuestHelper,
  GuestHelperError,
  GuestProtocolError,
  type GuestSyncTransport,
  HELPER_BYTES,
  HELPER_NAME,
  HELPER_SHA256,
  logger,
} from './guest_helper.ts'

const INCARNATION = '1'.repeat(32)
const SHA256 = createHash('sha256').digest('hex')
const TRANSFER = { id: 'xfer', parts: 1, size: 1, sha256: SHA256 }
const EMPTY_TRANSFER = { id: 'empty', parts: 0, size: 0, sha256: SHA256 }
const BLOCKING = [{ tag: 'tag', run: 'run', pids: [10, 20] }]
const ADMISSION = { state: 'closed', generation: 1 }
const GROUP = { populated: true, frozen: null, blocking: BLOCKING }
const ROOT = {
  root: 'data',
  path: '/data',
  incarnation: INCARNATION,
  cursor: 0,
  pending: null,
  sealed: { attempt: 'attempt', sha256: SHA256 },
  scratch_reset: false,
}
const STATE = { admission: ADMISSION, group: GROUP, roots: [ROOT] }
const CAPTURE = { root: 'data', incarnation: INCARNATION, epoch: 1, attempt: 'attempt', base: 0 }
const Request = z.looseObject({ id: z.string(), v: z.literal(1), op: z.string() })

function reply(line: string, fields: Record<string, unknown>): string {
  const { id } = Request.parse(JSON.parse(line))
  return JSON.stringify({ v: 1, id, ok: true, ...fields }) + '\n'
}

function respond(fields: Record<string, unknown>): GuestSyncTransport['exchange'] {
  return (line) => Promise.resolve(reply(line, fields))
}

function transport() {
  const exchange = vi.fn<GuestSyncTransport['exchange']>(respond(STATE))
  const upload = vi.fn<GuestSyncTransport['upload']>()
  const download = vi.fn<GuestSyncTransport['download']>()
  return {
    exchange,
    upload,
    download,
    reach: () => Promise.resolve({ state: 'running' as const }),
    pause: vi.fn<GuestSyncTransport['pause']>(),
    stop: vi.fn<GuestSyncTransport['stop']>(),
  }
}

async function* source(...chunks: Uint8Array[]): AsyncGenerator<Uint8Array> {
  for (const chunk of chunks) yield await Promise.resolve(chunk)
}

it('decodes every control operation and omits optional request fields', async () => {
  const wire = transport()
  const helper = new GuestHelper(wire)
  const digest = createHash('sha256').update(HELPER_BYTES).digest('hex')
  expect(await HELPER_SHA256).toBe(digest)
  expect(await HELPER_NAME).toBe(`helper-${digest.slice(0, 16)}.py`)
  const probe = {
    version: 1,
    sha256: digest,
    cgroup: { v2: true, home: '/cgroup', writable: true, freezer: false, reason: 'denied' },
    admission: ADMISSION,
    roots: [ROOT],
  }
  const openAdmission = { state: 'open', generation: 2 }
  const captured = { archive: TRANSFER, entries: 1, noop: false }

  async function check(
    invoke: () => Promise<unknown>,
    request: Record<string, unknown>,
    response: Record<string, unknown>,
    expected: unknown,
  ): Promise<void> {
    wire.exchange.mockClear().mockImplementation((line) => {
      const { id, v, ...fields } = Request.parse(JSON.parse(line))
      expect(v).toBe(1)
      expect(id).toMatch(/^[A-Za-z0-9_-]{1,64}$/u)
      expect(Object.hasOwn(request, 'id') ? { ...fields, id } : fields).toEqual(request)
      return Promise.resolve(reply(line, response))
    })
    expect(await invoke()).toEqual(expected)
    expect(wire.exchange).toHaveBeenCalledOnce()
  }

  await check(() => helper.probe(), { op: 'probe' }, probe, probe)
  await check(() => helper.state(), { op: 'state' }, STATE, STATE)
  await check(() => helper.state('data'), { op: 'state', root: 'data' }, STATE, STATE)
  await check(
    () => helper.closeAdmission(1),
    { op: 'close_admission', generation: 1 },
    { admission: ADMISSION },
    ADMISSION,
  )
  await check(
    () => helper.openAdmission(2),
    { op: 'open_admission', generation: 2 },
    { admission: openAdmission },
    openAdmission,
  )
  await check(() => helper.freeze(), { op: 'freeze' }, { group: GROUP }, GROUP)
  await check(() => helper.freeze(123), { op: 'freeze', timeout_ms: 123 }, { group: GROUP }, GROUP)
  await check(() => helper.thaw(), { op: 'thaw' }, { group: GROUP }, GROUP)
  const hydrate = {
    root: 'data',
    incarnation: INCARNATION,
    path: '/data',
    revision: 0,
    archive: TRANSFER,
  }
  await check(() => helper.hydrate(hydrate), { op: 'hydrate', ...hydrate }, ROOT, ROOT)
  const apply = {
    root: 'data',
    incarnation: INCARNATION,
    base: 0,
    revision: 1,
    archive: TRANSFER,
    tokens: TRANSFER,
  }
  await check(() => helper.apply(apply), { op: 'apply', ...apply }, ROOT, ROOT)
  const scratch = { mode: 'lifecycle', ignore: ['*.tmp'], include: [] }
  await check(
    () => helper.capture({ ...CAPTURE, scratch }),
    { op: 'capture', ...CAPTURE, scratch: { ignore: ['*.tmp'], include: [] } },
    captured,
    captured,
  )
  const ack = {
    root: 'data',
    incarnation: INCARNATION,
    attempt: 'attempt',
    sha256: SHA256,
    revision: 1,
  }
  await check(() => helper.ack(ack), { op: 'ack', ...ack }, ROOT, ROOT)
  await check(
    () => helper.exportTokens('data', INCARNATION),
    { op: 'export_tokens', root: 'data', incarnation: INCARNATION },
    { tokens: TRANSFER },
    TRANSFER,
  )
  await check(
    () => helper.exportTokens('data', INCARNATION),
    { op: 'export_tokens', root: 'data', incarnation: INCARNATION },
    { tokens: null },
    null,
  )
  await check(() => helper.dropTransfer('xfer'), { op: 'drop_transfer', id: 'xfer' }, {}, undefined)
})

it('replays the exact request after a dropped reply and gives up after three attempts', async () => {
  const wire = transport()
  const helper = new GuestHelper(wire)
  const loss = new GuestChannelLost('reply dropped')
  wire.exchange.mockRejectedValueOnce(loss).mockRejectedValueOnce(loss)
  expect(await helper.state('data')).toEqual(STATE)
  const lines = wire.exchange.mock.calls.map(([line]) => line)
  expect(lines).toHaveLength(3)
  expect(new Set(lines).size).toBe(1)

  wire.exchange.mockClear().mockRejectedValue(loss)
  await expect(helper.state()).rejects.toBe(loss)
  expect(wire.exchange).toHaveBeenCalledTimes(3)
})

it('replays a dropped thaw reply before processing a queued freeze', async () => {
  const wire = transport()
  const helper = new GuestHelper(wire)
  const channel = new ConcurrencyLimiter(1)
  let notifyApplied = (): void => undefined
  const thawApplied = new Promise<void>((resolve) => {
    notifyApplied = resolve
  })
  let dropReply = (): void => undefined
  const pendingReply = new Promise<void>((resolve) => {
    dropReply = resolve
  })
  const lines: string[] = []
  const operations: string[] = []
  let frozen = true
  wire.exchange.mockImplementation(async (line) => {
    const release = await channel.acquire()
    try {
      const { op } = Request.parse(JSON.parse(line))
      lines.push(line)
      operations.push(op)
      frozen = op === 'freeze'
      if (lines.length === 1) {
        notifyApplied()
        await pendingReply
        throw new GuestChannelLost('thaw reply dropped')
      }
      return reply(line, { group: { ...GROUP, frozen } })
    } finally {
      release()
    }
  })

  const thaw = helper.thaw()
  await thawApplied
  const freeze = helper.freeze()
  dropReply()
  const [thawResult, freezeResult] = await Promise.all([thaw, freeze])

  expect(operations).toEqual(['thaw', 'thaw', 'freeze'])
  expect(lines[0]).toBe(lines[1])
  expect(thawResult.frozen).toBe(false)
  expect(freezeResult.frozen).toBe(true)
  expect(frozen).toBe(true)
})

it('does not replay regular exchange errors or busy replies', async () => {
  const wire = transport()
  const helper = new GuestHelper(wire)
  const failure = new Error('provider refused')
  wire.exchange.mockRejectedValueOnce(failure)
  await expect(helper.thaw()).rejects.toBe(failure)

  const detail = { code: 'busy', message: 'writers are still active', blocking: BLOCKING }
  wire.exchange.mockImplementationOnce(respond({ ok: false, error: detail }))
  await expect(helper.thaw()).rejects.toMatchObject({
    name: GuestHelperError.name,
    code: 'busy',
    detail,
  })
  expect(wire.exchange).toHaveBeenCalledTimes(2)
})

it('keeps blocking process details on freeze timeout', async () => {
  const wire = transport()
  const detail = {
    code: 'freeze_timeout',
    message: 'Run groups did not freeze before the deadline',
    blocking: BLOCKING,
  }
  wire.exchange.mockImplementation(respond({ ok: false, error: detail }))
  await expect(new GuestHelper(wire).freeze()).rejects.toMatchObject({
    name: GuestHelperError.name,
    code: 'freeze_timeout',
    detail,
  })
  expect(wire.exchange).toHaveBeenCalledOnce()
})

it.each([
  ['wrong id', { id: 'other' }],
  ['wrong version', { v: 2 }],
  ['non-boolean status', { ok: 1 }],
  ['unsafe generation', { admission: { state: 'closed', generation: 2 ** 53 } }],
  ['boolean generation', { admission: { state: 'closed', generation: true } }],
  ['string group state', { group: { ...GROUP, frozen: 'false' } }],
  ['malformed root', { roots: [{ ...ROOT, sealed: { attempt: 'attempt' } }] }],
  ['relative root path', { roots: [{ ...ROOT, path: 'relative/root' }] }],
  ['parent traversal in root path', { roots: [{ ...ROOT, path: '/data/../other' }] }],
  ['dot segment in root path', { roots: [{ ...ROOT, path: '/data/.' }] }],
  ['trailing slash in root path', { roots: [{ ...ROOT, path: '/data/' }] }],
  ['double leading slash in root path', { roots: [{ ...ROOT, path: '//data' }] }],
  ['duplicate slash in root path', { roots: [{ ...ROOT, path: '/data//other' }] }],
  ['NUL byte in root path', { roots: [{ ...ROOT, path: '/data\0other' }] }],
  ['unknown error', { ok: false, error: { code: 'unexpected', message: 'error' } }],
  ['missing busy details', { ok: false, error: { code: 'busy', message: 'error' } }],
  [
    'missing freeze timeout details',
    { ok: false, error: { code: 'freeze_timeout', message: 'error' } },
  ],
  [
    'invalid busy PIDs',
    {
      ok: false,
      error: { code: 'busy', message: 'error', blocking: [{ ...BLOCKING[0], pids: [true] }] },
    },
  ],
])('rejects a reply with %s without retrying', async (_name, fields) => {
  const wire = transport()
  wire.exchange.mockImplementation(respond({ ...STATE, ...fields }))
  await expect(new GuestHelper(wire).state()).rejects.toBeInstanceOf(GuestProtocolError)
  expect(wire.exchange).toHaveBeenCalledTimes(1)
})

it.each([
  (line: string) => line.trimEnd(),
  (line: string) => line + line,
  () => '[\n',
  () => '[]\n',
])('rejects malformed control frames without retrying', async (corrupt) => {
  const wire = transport()
  wire.exchange.mockImplementation((line) => Promise.resolve(corrupt(reply(line, STATE))))
  await expect(new GuestHelper(wire).state()).rejects.toBeInstanceOf(GuestProtocolError)
  expect(wire.exchange).toHaveBeenCalledTimes(1)
})

it('bounds outgoing and incoming frames by UTF-8 bytes including the newline', async () => {
  const wire = transport()
  const helper = new GuestHelper(wire)
  const encoder = new TextEncoder()
  const base = {
    ...CAPTURE,
    scratch: { ignore: [''], include: [] },
    v: 1,
    id: 'x'.repeat(36),
    op: 'capture',
  }
  const available = FRAME_BYTES - encoder.encode(JSON.stringify(base) + '\n').byteLength
  const filler = 'é'.repeat(Math.floor(available / 2)) + 'x'.repeat(available % 2)
  const call = (ignore: string) =>
    helper.capture({ ...CAPTURE, scratch: { ignore: [ignore], include: [] } })
  wire.exchange.mockImplementation((line) => {
    expect(encoder.encode(line).byteLength).toBe(FRAME_BYTES)
    return Promise.resolve(reply(line, { archive: TRANSFER, entries: 0, noop: true }))
  })
  expect((await call(filler)).noop).toBe(true)
  await expect(call(filler + 'x')).rejects.toBeInstanceOf(GuestProtocolError)
  expect(wire.exchange).toHaveBeenCalledTimes(1)

  const padded = (line: string, excess: number) => {
    const value = reply(line, { ...STATE, ignored: 'é'.repeat(100) })
    return (
      value.slice(0, -1) +
      ' '.repeat(FRAME_BYTES - encoder.encode(value).byteLength + excess) +
      '\n'
    )
  }
  wire.exchange.mockImplementation((line) => Promise.resolve(padded(line, 0)))
  expect(await helper.state()).toEqual(STATE)
  wire.exchange.mockImplementation((line) => Promise.resolve(padded(line, 1)))
  await expect(helper.state()).rejects.toBeInstanceOf(GuestProtocolError)
})

it('rejects an unexpected guest version, digest, or malformed transfer reference', async () => {
  const wire = transport()
  const helper = new GuestHelper(wire)
  const probe = {
    version: 1,
    sha256: await HELPER_SHA256,
    cgroup: { v2: false, home: '/cgroup', writable: false, freezer: false, reason: null },
    admission: ADMISSION,
    roots: [],
  }
  wire.exchange
    .mockImplementationOnce(respond({ ...probe, version: 2 }))
    .mockImplementationOnce(respond({ ...probe, sha256: '0'.repeat(64) }))
    .mockImplementationOnce(respond({ tokens: { ...TRANSFER, parts: 2 } }))
    .mockImplementationOnce(respond({ tokens: EMPTY_TRANSFER }))
  await expect(helper.probe()).rejects.toThrow('unexpected guest helper version or digest')
  await expect(helper.probe()).rejects.toThrow('unexpected guest helper version or digest')
  await expect(helper.exportTokens('data', INCARNATION)).rejects.toBeInstanceOf(GuestProtocolError)
  await expect(helper.exportTokens('data', INCARNATION)).rejects.toBeInstanceOf(GuestProtocolError)
})

it('splits arbitrary chunks, retries individual parts, and verifies the streamed digest', async () => {
  const wire = transport()
  const helper = new GuestHelper(wire)
  const stored = new Map<number, Uint8Array>()
  wire.upload.mockImplementation((_id, part, bytes) => {
    stored.set(part, bytes.slice())
    if (wire.upload.mock.calls.length === 1) return Promise.reject(new Error('write reply dropped'))
    return Promise.resolve()
  })
  const bytes = new Uint8Array(SYNC_PART_BYTES + 2).fill(6)
  const header = Uint8Array.of(3)
  const transfer = await helper.upload(source(header, new Uint8Array(), bytes))
  const { id, ...reference } = transfer
  expect(id).toMatch(/^[A-Za-z0-9_-]{1,64}$/u)
  expect(reference).toEqual({
    parts: 2,
    size: SYNC_PART_BYTES + 3,
    sha256: createHash('sha256').update(header).update(bytes).digest('hex'),
  })
  expect(stored.get(0)?.byteLength).toBe(SYNC_PART_BYTES)
  expect(stored.get(0)?.[0]).toBe(3)
  expect(stored.get(1)).toEqual(Uint8Array.of(6, 6, 6))
  expect(wire.upload.mock.calls.map(([id, part]) => [id, part])).toEqual([
    [transfer.id, 0],
    [transfer.id, 0],
    [transfer.id, 1],
  ])
  wire.download
    .mockImplementation((_id, part) => {
      const payload = stored.get(part)
      if (payload === undefined) return Promise.reject(new Error('missing part'))
      return Promise.resolve(payload)
    })
    .mockRejectedValueOnce(new Error('read interrupted'))
  let partIndex = 0
  for await (const part of helper.download(transfer)) {
    const expected = stored.get(partIndex++)
    assert(expected !== undefined)
    expect(part.byteLength).toBe(expected.byteLength)
    expect(createHash('sha256').update(part).digest('hex')).toBe(
      createHash('sha256').update(expected).digest('hex'),
    )
  }
  expect(partIndex).toBe(2)
  expect(wire.download.mock.calls).toEqual([
    [transfer.id, 0],
    [transfer.id, 0],
    [transfer.id, 1],
  ])
})

it('copies short chunks before pulling from a producer that reuses its buffer', async () => {
  const wire = transport()
  async function* chunks(): AsyncGenerator<Uint8Array> {
    const buffer = Uint8Array.of(1, 2)
    yield await Promise.resolve(buffer)
    buffer.set([3, 4])
    yield buffer
    buffer.set([5, 6])
  }

  const transfer = await new GuestHelper(wire).upload(chunks())
  const expected = Uint8Array.of(1, 2, 3, 4)
  expect(wire.upload).toHaveBeenCalledExactlyOnceWith(transfer.id, 0, expected)
  expect(transfer.sha256).toBe(createHash('sha256').update(expected).digest('hex'))
})

it('closes a self-iterating upload source once after exhausting write retries', async () => {
  const wire = transport()
  const failure = new Error('file transport failed')
  wire.upload.mockRejectedValue(failure)
  wire.exchange.mockImplementation(respond({}))
  const iterator = {
    [Symbol.asyncIterator]() {
      return this
    },
    next: vi.fn<AsyncIterator<Uint8Array>['next']>().mockResolvedValue({
      done: false,
      value: new Uint8Array(SYNC_PART_BYTES),
    }),
    return: vi.fn<NonNullable<AsyncIterator<Uint8Array>['return']>>().mockResolvedValue({
      done: true,
      value: undefined,
    }),
  }

  await expect(new GuestHelper(wire).upload(iterator)).rejects.toBe(failure)
  expect(wire.upload).toHaveBeenCalledTimes(3)
  expect(iterator.next).toHaveBeenCalledOnce()
  expect(iterator.return).toHaveBeenCalledOnce()
})

it('drops a partial upload after a later part exhausts its retries', async () => {
  const wire = transport()
  const helper = new GuestHelper(wire)
  const failure = new Error('file transport failed')
  wire.upload.mockResolvedValueOnce(undefined).mockRejectedValue(failure)
  wire.download.mockRejectedValue(failure)
  wire.exchange.mockImplementation(respond({}))
  await expect(helper.upload(source(new Uint8Array(SYNC_PART_BYTES + 1)))).rejects.toBe(failure)
  const ids = wire.upload.mock.calls.map(([id]) => id)
  expect(new Set(ids).size).toBe(1)
  expect(wire.upload.mock.calls.map(([, part]) => part)).toEqual([0, 1, 1, 1])
  expect(wire.exchange).toHaveBeenCalledWith(
    JSON.stringify({ v: 1, id: ids[0], op: 'drop_transfer' }) + '\n',
  )
  await expect(helper.download({ ...TRANSFER, size: 1, parts: 1 }).next()).rejects.toBe(failure)
  expect(wire.download).toHaveBeenCalledTimes(3)
})

it('preserves a source failure when its staged transfer could not be dropped', async () => {
  const wire = transport()
  const failure = new Error('source failed')
  const cleanupFailure = new Error('cleanup failed')
  wire.exchange.mockRejectedValue(cleanupFailure)
  async function* brokenSource(): AsyncGenerator<Uint8Array> {
    yield* source(new Uint8Array(SYNC_PART_BYTES))
    throw failure
  }
  const debug = vi.fn()
  logger.debug = debug
  try {
    await expect(new GuestHelper(wire).upload(brokenSource())).rejects.toBe(failure)
  } finally {
    delete logger.debug
  }
  expect(wire.upload).toHaveBeenCalledOnce()
  const id = wire.upload.mock.calls[0]?.[0]
  expect(wire.exchange).toHaveBeenCalledExactlyOnceWith(
    JSON.stringify({ v: 1, id, op: 'drop_transfer' }) + '\n',
  )
  expect(debug).toHaveBeenCalledExactlyOnceWith(
    'could not drop guest transfer ' + String(id),
    cleanupFailure,
  )
})

it('rejects an empty upload without staging it', async () => {
  const wire = transport()
  await expect(new GuestHelper(wire).upload(source(new Uint8Array()))).rejects.toThrow('empty')
  expect(wire.upload).not.toHaveBeenCalled()
  expect(wire.exchange).not.toHaveBeenCalled()
})

it('rejects an empty transfer reference before accessing the transport', async () => {
  const wire = transport()
  const helper = new GuestHelper(wire)
  wire.exchange.mockImplementation(respond(ROOT))
  await expect(helper.download(EMPTY_TRANSFER).next()).rejects.toBeInstanceOf(GuestProtocolError)
  await expect(
    helper.hydrate({
      root: 'data',
      incarnation: INCARNATION,
      path: '/data',
      revision: 0,
      archive: EMPTY_TRANSFER,
    }),
  ).rejects.toBeInstanceOf(GuestProtocolError)
  await expect(
    helper.apply({
      root: 'data',
      incarnation: INCARNATION,
      base: 0,
      revision: 1,
      archive: TRANSFER,
      tokens: EMPTY_TRANSFER,
    }),
  ).rejects.toBeInstanceOf(GuestProtocolError)
  expect(wire.download).not.toHaveBeenCalled()
  expect(wire.exchange).not.toHaveBeenCalled()
})

it('rejects wrong part sizes or digests without retry', async () => {
  const wire = transport()
  const helper = new GuestHelper(wire)
  wire.download.mockResolvedValueOnce(Uint8Array.of(1, 2)).mockResolvedValueOnce(Uint8Array.of(1))
  await expect(helper.download(TRANSFER).next()).rejects.toThrow('wrong size')
  const body = helper.download(TRANSFER)
  expect(await body.next()).toEqual({ value: Uint8Array.of(1), done: false })
  await expect(body.next()).rejects.toThrow('digest mismatch')
  expect(wire.download).toHaveBeenCalledTimes(2)
})
