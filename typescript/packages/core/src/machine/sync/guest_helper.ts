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

import * as z from 'zod'
import { ConcurrencyLimiter } from '../../concurrency/limiter.ts'
import guestSource from '../../generated/sync_guest.ts'
import { closeQuietly } from '../../io/stream.ts'
import type { JsonValue } from '../../types.ts'
import { Digest, sha256Hex } from '../../utils/hash.ts'
import { posixNormpath } from '../../utils/path.ts'
import { SYNC_PART_BYTES } from '../constants.ts'
import type { ScratchPolicy } from './types.ts'

export const FRAME_BYTES = 65_536
const ATTEMPTS = 3
const encoder = new TextEncoder()

export const logger: { debug?: (message: string, error: unknown) => void } = {}

export const HELPER_BYTES = encoder.encode(guestSource)
export const HELPER_SHA256 = sha256Hex(HELPER_BYTES)
export const HELPER_NAME = HELPER_SHA256.then((digest) => `helper-${digest.slice(0, 16)}.py`)

export type GuestReach = { readonly state: 'running' } | { readonly state: 'destroyed' }

export interface GuestSyncTransport {
  /** Resume the recorded sandbox if paused. Transient failures throw. */
  reach(): Promise<GuestReach>
  /** A dropped control stream throws GuestChannelLost. The next call reopens it. */
  exchange(line: string): Promise<string>
  /** Overwrite a single transfer part. */
  upload(id: string, part: number, bytes: Uint8Array): Promise<void>
  download(id: string, part: number): Promise<Uint8Array>
  pause(): Promise<void>
  stop(): Promise<void>
}

export class GuestChannelLost extends Error {
  override readonly name = 'GuestChannelLost'
}

export class GuestProtocolError extends Error {
  override readonly name = 'GuestProtocolError'
}

const Identifier = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u)
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/u)
const Counter = z.int().nonnegative()
const GuestTransfer = z
  .object({ id: Identifier, parts: Counter.min(1), size: Counter.min(1), sha256: Sha256 })
  .refine(({ parts, size }) => parts === Math.ceil(size / SYNC_PART_BYTES))
type GuestTransfer = Readonly<z.infer<typeof GuestTransfer>>

const Admission = z.object({ state: z.enum(['open', 'closed']), generation: Counter.min(1) })
const AdmissionReply = z.object({ admission: Admission })
const BlockingRun = z.object({ tag: z.string(), run: z.string(), pids: z.array(Counter.min(1)) })
const Group = z.object({
  populated: z.boolean().nullable(),
  frozen: z.boolean().nullable(),
  blocking: z.array(BlockingRun),
})
const GroupReply = z.object({ group: Group })
const Sealed = z.object({ attempt: Identifier, sha256: Sha256 })

function checkRootPath(path: string): boolean {
  return (
    path.startsWith('/') &&
    !path.startsWith('//') &&
    !path.includes('\0') &&
    !/[\uD800-\uDFFF]/u.test(path) &&
    posixNormpath(path) === path
  )
}

const Root = z.object({
  root: Identifier,
  path: z.string().refine(checkRootPath),
  incarnation: z.string().regex(/^[0-9a-f]{32}$/u),
  cursor: Counter.nullable(),
  pending: Counter.nullable(),
  sealed: Sealed.nullable(),
  scratch_reset: z.boolean(),
})
const Cgroup = z.object({
  v2: z.boolean(),
  home: z.string(),
  writable: z.boolean(),
  freezer: z.boolean(),
  reason: z.string().nullable(),
})
const Probe = z.object({
  version: Counter,
  sha256: Sha256,
  cgroup: Cgroup,
  admission: Admission,
  roots: z.array(Root),
})
const State = z.object({ admission: Admission, group: Group, roots: z.array(Root) })
const Capture = z.object({ archive: GuestTransfer, entries: Counter, noop: z.boolean() })
const Tokens = z.object({ tokens: GuestTransfer.nullable() })
const Empty = z.object({})

const ErrorDetail = z.object({
  code: z.enum([
    'bad_request',
    'version',
    'fence',
    'unexpected_tree',
    'admission_open',
    'pending_apply',
    'group_unknown',
    'freezer_unavailable',
    'thaw_uncertain',
    'transfer',
    'limit',
    'swapped_root',
    'device_crossing',
    'io',
  ]),
  message: z.string(),
})
const BlockingFailure = z.object({
  code: z.enum(['busy', 'freeze_timeout']),
  message: z.string(),
  blocking: z.array(BlockingRun),
})
const ArchiveFailure = z.object({
  code: z.literal('archive'),
  message: z.string(),
  reason: z.string(),
})
const SealedPending = z.object({
  code: z.literal('sealed_pending'),
  message: z.string(),
  attempt: Identifier,
})
const PathFailure = z.object({
  code: z.enum(['special_replaced', 'capture_ambiguous']),
  message: z.string(),
  path: z.string(),
})
const Failure = z.discriminatedUnion('code', [
  ErrorDetail,
  BlockingFailure,
  ArchiveFailure,
  SealedPending,
  PathFailure,
])
type Failure = z.infer<typeof Failure>

export class GuestHelperError extends Error {
  override readonly name = 'GuestHelperError'

  constructor(readonly detail: Failure) {
    super(detail.message)
  }

  get code(): Failure['code'] {
    return this.detail.code
  }
}

const Reply = z.looseObject({ v: Counter, id: Identifier, ok: z.boolean() })

export function validFrame(line: string): boolean {
  return (
    line.length > 0 &&
    line.length <= FRAME_BYTES &&
    line.indexOf('\n') === line.length - 1 &&
    encoder.encode(line).byteLength <= FRAME_BYTES
  )
}

function checkFrame(line: string): void {
  if (!validFrame(line)) {
    throw new GuestProtocolError(
      'guest control frame must be one line of at most 65536 UTF-8 bytes',
    )
  }
}

function decode<T>(
  schema: z.ZodType<T>,
  value: unknown,
  message = 'invalid guest control reply',
): T {
  const result = schema.safeParse(value)
  if (!result.success) throw new GuestProtocolError(message, { cause: result.error })
  return result.data
}

function decodeReply(line: string, id: string): z.infer<typeof Reply> {
  checkFrame(line)
  let value: unknown
  try {
    value = JSON.parse(line)
  } catch (cause) {
    throw new GuestProtocolError('invalid guest control JSON', { cause })
  }
  const reply = decode(Reply, value)
  if (reply.id !== id || reply.v !== 1) {
    throw new GuestProtocolError('guest control reply has the wrong id or version')
  }
  if (!reply.ok) throw new GuestHelperError(decode(Failure, reply.error))
  return reply
}

async function retry<T>(
  run: () => Promise<T>,
  retryIf: (error: unknown) => boolean = () => true,
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run()
    } catch (error) {
      if (attempt === ATTEMPTS || !retryIf(error)) throw error
      logger.debug?.(`retrying guest operation after attempt ${String(attempt)}`, error)
    }
  }
}

export class GuestHelper {
  private static readonly transferRequest = z.object({
    archive: GuestTransfer,
    tokens: GuestTransfer.optional(),
  })

  private readonly control = new ConcurrencyLimiter(1)

  constructor(private readonly transport: GuestSyncTransport) {}

  private async request<T>(
    op: string,
    shape: z.ZodType<T>,
    fields: Readonly<Record<string, JsonValue | undefined>> = {},
    id: string = crypto.randomUUID(),
  ): Promise<T> {
    const line = JSON.stringify({ ...fields, v: 1, id, op }) + '\n'
    checkFrame(line)
    const release = await this.control.acquire()
    try {
      const reply = await retry(
        () => this.transport.exchange(line),
        (error) => error instanceof GuestChannelLost,
      )
      return decode(shape, decodeReply(reply, id))
    } finally {
      release()
    }
  }

  async probe(): Promise<z.infer<typeof Probe>> {
    const result = await this.request('probe', Probe)
    if (result.version !== 1 || result.sha256 !== (await HELPER_SHA256)) {
      throw new GuestProtocolError('unexpected guest helper version or digest')
    }
    return result
  }

  state(root?: string): Promise<z.infer<typeof State>> {
    return this.request('state', State, { root })
  }

  async closeAdmission(generation: number): Promise<z.infer<typeof Admission>> {
    return (await this.request('close_admission', AdmissionReply, { generation })).admission
  }

  async openAdmission(generation: number): Promise<z.infer<typeof Admission>> {
    return (await this.request('open_admission', AdmissionReply, { generation })).admission
  }

  async freeze(timeoutMs?: number): Promise<z.infer<typeof Group>> {
    return (await this.request('freeze', GroupReply, { timeout_ms: timeoutMs })).group
  }

  async thaw(): Promise<z.infer<typeof Group>> {
    return (await this.request('thaw', GroupReply)).group
  }

  async hydrate(fields: {
    readonly root: string
    readonly path: string
    readonly incarnation: string
    readonly revision: number
    readonly archive: GuestTransfer
    readonly tokens?: GuestTransfer
  }): Promise<z.infer<typeof Root>> {
    const transfer = decode(GuestHelper.transferRequest, fields, 'invalid guest transfer reference')
    return this.request('hydrate', Root, { ...fields, ...transfer })
  }

  async apply(fields: {
    readonly root: string
    readonly incarnation: string
    readonly base: number
    readonly revision: number
    readonly archive: GuestTransfer
    readonly tokens?: GuestTransfer
  }): Promise<z.infer<typeof Root>> {
    const transfer = decode(GuestHelper.transferRequest, fields, 'invalid guest transfer reference')
    return this.request('apply', Root, { ...fields, ...transfer })
  }

  capture(fields: {
    readonly root: string
    readonly incarnation: string
    readonly epoch: number
    readonly attempt: string
    readonly base: number
    readonly scratch: ScratchPolicy
  }): Promise<z.infer<typeof Capture>> {
    const {
      scratch: { ignore, include },
    } = fields
    return this.request('capture', Capture, {
      ...fields,
      scratch: { ignore: [...ignore], include: [...include] },
    })
  }

  ack(fields: {
    readonly root: string
    readonly incarnation: string
    readonly attempt: string
    readonly sha256: string
    readonly revision: number
  }): Promise<z.infer<typeof Root>> {
    return this.request('ack', Root, fields)
  }

  async exportTokens(root: string, incarnation: string): Promise<GuestTransfer | null> {
    return (await this.request('export_tokens', Tokens, { root, incarnation })).tokens
  }

  /** Drop the transfer identified by this operation's request ID. */
  async dropTransfer(id: string): Promise<void> {
    if (!Identifier.safeParse(id).success) throw new GuestProtocolError('invalid guest transfer id')
    await this.request('drop_transfer', Empty, {}, id)
  }

  async upload(source: AsyncIterable<Uint8Array>): Promise<GuestTransfer> {
    const id = crypto.randomUUID()
    const hash = new Digest('sha256')
    let parts = 0
    const send = (part: Uint8Array) => {
      hash.update(part)
      const index = parts++
      return retry(() => this.transport.upload(id, index, part))
    }
    try {
      const buffer = new Uint8Array(SYNC_PART_BYTES)
      let used = 0
      let size = 0
      const iterator = source[Symbol.asyncIterator]()
      try {
        for (;;) {
          const result = await iterator.next()
          if (result.done) break
          const chunk = result.value
          size += chunk.byteLength
          if (!Number.isSafeInteger(size))
            throw new GuestProtocolError('guest transfer is too large')
          for (let offset = 0; offset < chunk.byteLength;) {
            const length = Math.min(SYNC_PART_BYTES - used, chunk.byteLength - offset)
            buffer.set(chunk.subarray(offset, offset + length), used)
            offset += length
            used += length
            if (used === SYNC_PART_BYTES) {
              await send(buffer)
              used = 0
            }
          }
        }
      } finally {
        await closeQuietly(iterator)
      }
      if (size === 0) throw new GuestProtocolError('guest transfer is empty')
      if (used > 0) await send(buffer.subarray(0, used))
      return { id, parts, size, sha256: hash.digest() }
    } catch (error) {
      if (parts > 0) {
        try {
          await this.dropTransfer(id)
        } catch (cleanupError) {
          logger.debug?.(`could not drop guest transfer ${id}`, cleanupError)
        }
      }
      throw error
    } finally {
      hash.close()
    }
  }

  /** Consume through EOF to verify the transfer digest. */
  async *download(transfer: GuestTransfer): AsyncGenerator<Uint8Array> {
    const { id, parts, size, sha256 } = decode(GuestTransfer, transfer)
    const hash = new Digest('sha256')
    try {
      for (let part = 0; part < parts; part++) {
        const bytes = await retry(() => this.transport.download(id, part))
        if (bytes.byteLength !== Math.min(SYNC_PART_BYTES, size - part * SYNC_PART_BYTES)) {
          throw new GuestProtocolError('guest transfer part has the wrong size')
        }
        hash.update(bytes)
        yield bytes
      }
      if (hash.digest() !== sha256) throw new GuestProtocolError('guest transfer digest mismatch')
    } finally {
      hash.close()
    }
  }
}
