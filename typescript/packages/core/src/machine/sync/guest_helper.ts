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

import { rechunk } from '../../io/stream.ts'
import type { ByteSource } from '../../io/types.ts'
import { Digest } from '../../utils/hash.ts'
import { getLogger } from '../../utils/log.ts'
import type { ScratchPolicy } from './types.ts'

// The guest's control protocol version, on every request and reply.
export const CONTROL_VERSION = 1
// The size of every transfer part but a transfer's last.
export const SYNC_PART_BYTES = 4 * 1024 * 1024
// The most one control request or reply line may be, newline included.
export const CONTROL_LINE_BYTES = 65_536
// How many times a control request is sent when its channel drops: every
// guest operation answers a repeat the way it answered the first.
const CONTROL_ATTEMPTS = 3
const IDENTIFIER = /^[A-Za-z0-9_-]{1,64}$/u
const DIGEST = /^[0-9a-f]{64}$/u

const logger = getLogger('mirage.machine.sync.guest_helper')

/** Bulk bytes moved as numbered parts under the guest's `transfers/<id>/`. */
export interface GuestTransfer {
  readonly id: string
  readonly parts: number
  readonly size: number
  readonly sha256: string
}

/** A typed refusal from the guest: a code, a message and its details. */
export interface GuestFailure {
  readonly code: string
  readonly message: string
  readonly [detail: string]: unknown
}

/** A run's sealed capture, as the guest reports it. */
export interface SealedCapture {
  readonly archive: GuestTransfer
  readonly entries: number
  readonly noop: boolean
  readonly image: boolean
  readonly exit: number | null
  readonly proof: 'empty' | 'frozen'
  readonly blockers: readonly unknown[]
  readonly carry: GuestTransfer | null
  readonly scratch: readonly string[]
  readonly excluded: readonly string[]
}

/** One replica the guest keeps. */
export interface GuestRoot {
  readonly root: string
  readonly path: string
  readonly incarnation: string
  readonly cursor: number | null
  readonly pending: number | null
  readonly sealed: { readonly attempt: string; readonly sha256: string } | null
  readonly armed: string | null
  /** Whether the armed run's supervisor still runs; only `state` reports it. */
  readonly execActive: boolean
}

/** What a replica's root knows of a run it may have claimed. */
export type GuestClaim = 'armed' | 'sealed' | 'finished'

const CLAIMS: readonly GuestClaim[] = ['armed', 'sealed', 'finished']

/** What `state` reports: admission, the run groups and the replicas. */
export interface GuestState {
  readonly admission: Readonly<Record<string, unknown>>
  readonly group: Readonly<Record<string, unknown>>
  readonly roots: readonly GuestRoot[]
}

/** What `probe` reports of the guest build. */
export interface GuestProbe {
  readonly version: number
  readonly msync: number
  readonly packageVersion: string
  readonly roots: readonly GuestRoot[]
}

/** The control channel dropped before a reply came; a repeat may succeed. */
export class GuestChannelLost extends Error {
  override readonly name = 'GuestChannelLost'
  /**
   * The guest's exit status when it ran but answered no reply line, as a
   * binary without `sync` does; undefined when the control line failed.
   */
  readonly status: number | undefined

  constructor(message: string, options?: ErrorOptions & { status?: number }) {
    super(message, options)
    this.status = options?.status
  }
}

/** The guest answered with something that is not its protocol. */
export class GuestProtocolError extends Error {
  override readonly name = 'GuestProtocolError'
}

/** The guest refused an operation; `detail` is its typed refusal. */
export class GuestHelperError extends Error {
  override readonly name = 'GuestHelperError'

  constructor(readonly detail: GuestFailure) {
    super(`${detail.code}: ${detail.message}`)
  }

  get code(): string {
    return this.detail.code
  }
}

/**
 * How the host reaches one machine's guest: a control exchange, one
 * request line for one reply line, and transfer parts each way.
 */
export interface GuestSyncTransport {
  exchange(line: string, signal?: AbortSignal): Promise<string>
  upload(id: string, part: number, bytes: Uint8Array, signal?: AbortSignal): Promise<void>
  download(id: string, part: number, signal?: AbortSignal): Promise<Uint8Array>
}

/** `value` as a JSON object, or a protocol error naming `what`. */
export function objectOf(value: unknown, what: string): Readonly<Record<string, unknown>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new GuestProtocolError(`${what} is not an object`)
  }
  return value as Record<string, unknown>
}

function textOf(object: Readonly<Record<string, unknown>>, key: string): string {
  const value = object[key]
  if (typeof value !== 'string') throw new GuestProtocolError(`${key} is not text`)
  return value
}

function countOf(object: Readonly<Record<string, unknown>>, key: string): number {
  const value = object[key]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new GuestProtocolError(`${key} is not a count`)
  }
  return value
}

function nullableCountOf(object: Readonly<Record<string, unknown>>, key: string): number | null {
  return object[key] === null || object[key] === undefined ? null : countOf(object, key)
}

function flagOf(object: Readonly<Record<string, unknown>>, key: string): boolean {
  const value = object[key]
  if (typeof value !== 'boolean') throw new GuestProtocolError(`${key} is not a flag`)
  return value
}

function textsOf(object: Readonly<Record<string, unknown>>, key: string): string[] {
  const value = object[key]
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new GuestProtocolError(`${key} is not a list of text`)
  }
  return value
}

/** A transfer reference, checked as the guest checks one. */
export function transferOf(value: unknown): GuestTransfer {
  const object = objectOf(value, 'transfer')
  const transfer = {
    id: textOf(object, 'id'),
    parts: countOf(object, 'parts'),
    size: countOf(object, 'size'),
    sha256: textOf(object, 'sha256'),
  }
  if (
    !IDENTIFIER.test(transfer.id) ||
    !DIGEST.test(transfer.sha256) ||
    transfer.size === 0 ||
    transfer.parts !== Math.ceil(transfer.size / SYNC_PART_BYTES)
  ) {
    throw new GuestProtocolError('invalid transfer reference')
  }
  return transfer
}

/** A typed refusal: a code and a message, with whatever details it adds. */
export function failureOf(value: unknown): GuestFailure {
  const object = objectOf(value, 'refusal')
  textOf(object, 'code')
  textOf(object, 'message')
  return object as GuestFailure
}

/** A sealed capture's reply. */
export function sealedOf(value: unknown): SealedCapture {
  const object = objectOf(value, 'sealed capture')
  const proof = textOf(object, 'proof')
  if (proof !== 'empty' && proof !== 'frozen') throw new GuestProtocolError('unknown proof')
  if (!Array.isArray(object.blockers)) throw new GuestProtocolError('blockers is not a list')
  return {
    archive: transferOf(object.archive),
    entries: countOf(object, 'entries'),
    noop: flagOf(object, 'noop'),
    image: flagOf(object, 'image'),
    exit: nullableCountOf(object, 'exit'),
    proof,
    blockers: object.blockers as unknown[],
    carry: object.carry === null ? null : transferOf(object.carry),
    scratch: textsOf(object, 'scratch'),
    excluded: textsOf(object, 'excluded'),
  }
}

/** One replica's record. */
export function rootOf(value: unknown): GuestRoot {
  const object = objectOf(value, 'replica')
  const sealed = object.sealed === null ? null : objectOf(object.sealed, 'seal')
  return {
    root: textOf(object, 'root'),
    path: textOf(object, 'path'),
    incarnation: textOf(object, 'incarnation'),
    cursor: nullableCountOf(object, 'cursor'),
    pending: nullableCountOf(object, 'pending'),
    sealed:
      sealed === null
        ? null
        : { attempt: textOf(sealed, 'attempt'), sha256: textOf(sealed, 'sha256') },
    armed: object.armed === null ? null : textOf(object, 'armed'),
    execActive: object.exec_active === true,
  }
}

function rootsOf(reply: Readonly<Record<string, unknown>>): GuestRoot[] {
  if (!Array.isArray(reply.roots)) throw new GuestProtocolError('roots is not a list')
  return reply.roots.map(rootOf)
}

/**
 * The guest's control operations over one transport, each request one
 * JSON line answered by one reply line that names it.
 */
export class GuestHelper {
  constructor(private readonly transport: GuestSyncTransport) {}

  /** Send `op` and return its reply's fields, or throw the guest's refusal. */
  private async request(
    op: string,
    fields: Readonly<Record<string, unknown>> = {},
    signal?: AbortSignal,
    id: string = crypto.randomUUID(),
  ): Promise<Readonly<Record<string, unknown>>> {
    const line = `${JSON.stringify({ v: CONTROL_VERSION, id, op, ...fields })}\n`
    if (new TextEncoder().encode(line).byteLength > CONTROL_LINE_BYTES) {
      throw new GuestProtocolError(`${op} request is longer than one control line`)
    }
    for (let attempt = 1; ; attempt++) {
      let raw: string
      try {
        raw = await this.transport.exchange(line, signal)
      } catch (error) {
        if (!(error instanceof GuestChannelLost) || attempt === CONTROL_ATTEMPTS) throw error
        logger.debug?.(`guest ${op}: channel lost, sending it again: ${String(error)}`)
        continue
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch (cause) {
        throw new GuestProtocolError(`${op} reply is not JSON`, { cause })
      }
      const reply = objectOf(parsed, `${op} reply`)
      if (reply.v !== CONTROL_VERSION || reply.id !== id) {
        throw new GuestProtocolError(`${op} reply has the wrong version or id`)
      }
      if (reply.ok !== true) throw new GuestHelperError(failureOf(reply.error))
      return reply
    }
  }

  /** The guest build and its replicas. */
  async probe(signal?: AbortSignal): Promise<GuestProbe> {
    const reply = await this.request('probe', {}, signal)
    return {
      version: countOf(reply, 'version'),
      msync: countOf(reply, 'msync'),
      packageVersion: textOf(reply, 'package_version'),
      roots: rootsOf(reply),
    }
  }

  /**
   * What the guest's replica of `root` knows of run `run`, or null when it
   * never claimed it (or holds no replica of `root`). Once admission is
   * closed past the run's generation, null means the run's line never
   * started and never will.
   */
  async claimOf(root: string, run: string, signal?: AbortSignal): Promise<GuestClaim | null> {
    const reply = await this.request('state', { root, run }, signal)
    if (!Array.isArray(reply.roots)) throw new GuestProtocolError('roots is not a list')
    const record: unknown = reply.roots[0]
    if (record === undefined) return null
    const claim = objectOf(record, 'replica').claim
    if (claim === null) return null
    const known = CLAIMS.find((name) => name === claim)
    if (known === undefined) throw new GuestProtocolError('claim is not a known claim')
    return known
  }

  /** Admission, the run groups, and the replicas (`root`'s alone when given). */
  async state(root?: string, signal?: AbortSignal): Promise<GuestState> {
    const reply = await this.request('state', root === undefined ? {} : { root }, signal)
    return {
      admission: objectOf(reply.admission, 'admission'),
      group: objectOf(reply.group, 'group'),
      roots: rootsOf(reply),
    }
  }

  /**
   * Freeze every run group, waiting up to `timeoutMs` (the guest's default
   * when unset) for the kernel to report them frozen; admission must be
   * closed. Groups that do not freeze in time fail `freeze_timeout`, naming
   * the groups still `blocking`, and are released.
   */
  async freeze(timeoutMs?: number, signal?: AbortSignal): Promise<void> {
    await this.request('freeze', timeoutMs === undefined ? {} : { timeout_ms: timeoutMs }, signal)
  }

  /** Release every run group a freeze held. */
  async thaw(signal?: AbortSignal): Promise<void> {
    await this.request('thaw', {}, signal)
  }

  /** Close admission through `generation`, so no run at or below it starts. */
  async closeAdmission(generation: number, signal?: AbortSignal): Promise<void> {
    await this.request('close_admission', { generation }, signal)
  }

  /** Make the replica at `path` from the uploaded hydrate archive. */
  async hydrate(
    fields: {
      readonly root: string
      readonly path: string
      readonly incarnation: string
      readonly revision: number
      readonly archive: GuestTransfer
    },
    signal?: AbortSignal,
  ): Promise<GuestRoot> {
    return rootOf(await this.request('hydrate', fields, signal))
  }

  /** Seal what changed since the replica's baseline as run `attempt`. */
  async capture(
    fields: {
      readonly root: string
      readonly incarnation: string
      readonly epoch: number
      readonly attempt: string
      readonly base: number
      readonly scratch: ScratchPolicy
    },
    signal?: AbortSignal,
  ): Promise<SealedCapture> {
    const { exclude, include } = fields.scratch
    return sealedOf(
      await this.request(
        'capture',
        { ...fields, scratch: { exclude: [...exclude], include: [...include] } },
        signal,
      ),
    )
  }

  /** Take the sealed capture `attempt` as published at `revision`. */
  async ack(
    fields: {
      readonly root: string
      readonly incarnation: string
      readonly attempt: string
      readonly sha256: string
      readonly revision: number
    },
    signal?: AbortSignal,
  ): Promise<GuestRoot> {
    return rootOf(await this.request('ack', fields, signal))
  }

  /** Drop the sealed capture `attempt` and keep the baseline it was taken from. */
  async discardAttempt(
    fields: {
      readonly root: string
      readonly incarnation: string
      readonly attempt: string
      readonly sha256: string
    },
    signal?: AbortSignal,
  ): Promise<GuestRoot> {
    const { root, incarnation, attempt, sha256 } = fields
    return rootOf(
      await this.request('discard_attempt', { root, incarnation, attempt, sha256 }, signal),
    )
  }

  /**
   * Drop the root's replica `incarnation`, one the lease no longer names,
   * with its folder while that is still the one hydrated. A root the guest
   * does not hold is already dropped.
   */
  async dropRoot(
    fields: { readonly root: string; readonly incarnation: string },
    signal?: AbortSignal,
  ): Promise<void> {
    await this.request('drop_root', fields, signal)
  }

  /** Remove transfer `id` from the guest. */
  async dropTransfer(id: string, signal?: AbortSignal): Promise<void> {
    await this.request('drop_transfer', { id }, signal)
  }

  /** Upload `source` as a new transfer, in parts, and return its reference. */
  async upload(source: ByteSource, signal?: AbortSignal): Promise<GuestTransfer> {
    const id = crypto.randomUUID()
    const digest = new Digest('sha256')
    let parts = 0
    let size = 0
    try {
      for await (const part of rechunk(source, SYNC_PART_BYTES)) {
        digest.update(part)
        await this.transport.upload(id, parts, part, signal)
        parts += 1
        size += part.byteLength
      }
      if (size === 0) throw new GuestProtocolError('a transfer cannot be empty')
      return { id, parts, size, sha256: digest.digest() }
    } catch (error) {
      if (parts > 0) await this.dropTransfer(id).catch(() => undefined)
      throw error
    } finally {
      digest.close()
    }
  }

  /** The bytes of `transfer`, part by part, checked against its digest at the end. */
  async *download(transfer: GuestTransfer, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
    const digest = new Digest('sha256')
    try {
      for (let part = 0; part < transfer.parts; part++) {
        const bytes = await this.transport.download(transfer.id, part, signal)
        if (
          bytes.byteLength !== Math.min(SYNC_PART_BYTES, transfer.size - part * SYNC_PART_BYTES)
        ) {
          throw new GuestProtocolError('transfer part has the wrong size')
        }
        digest.update(bytes)
        yield bytes
      }
      if (digest.digest() !== transfer.sha256) {
        throw new GuestProtocolError('transfer does not match its digest')
      }
    } finally {
      digest.close()
    }
  }
}
