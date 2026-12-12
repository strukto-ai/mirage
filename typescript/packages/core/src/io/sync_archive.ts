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

import { StreamRefusal } from '../rs/errors.ts'
import { closeStream, openStream, type OpenStream } from '../rs/stream.ts'
import { CHUNK_SIZE, chunks } from './cooperative.ts'
import { SyncArchiveError } from './errors.ts'
import { YieldBudget } from './yield_budget.ts'

/** The most entries one archive may hold. Mirrors Python's `ARCHIVE_ENTRY_LIMIT`. */
export const ARCHIVE_ENTRY_LIMIT = 50_000

/** The most header bytes one archive may hold, its end record's included. Mirrors Python's `ARCHIVE_HEADER_BYTES`. */
export const ARCHIVE_HEADER_BYTES = 8 * 1024 * 1024

/** The most UTF-8 bytes in a root-relative path (msync's PATH_BYTES). */
export const ARCHIVE_PATH_BYTES = 4096

/** What an `MSYNC1` archive carries the receiver to do. Mirrors Python's `ArchivePurpose`. */
export type ArchivePurpose = 'hydrate' | 'apply' | 'capture' | 'image'

/**
 * An archive's first record. A hydrate sets only `target`, an apply `base`
 * and `target`, a capture or an image `epoch`, `attempt` and `base`.
 * Mirrors Python's `ArchiveControl`.
 */
export interface ArchiveControl {
  readonly type: 'control'
  readonly purpose: ArchivePurpose
  readonly root: string
  readonly incarnation: string
  readonly epoch: number | null
  readonly attempt: string | null
  readonly base: number | null
  readonly target: number | null
}

/** A directory, by its permission bits and modification time. Mirrors Python's `ArchiveDirectory`. */
export interface ArchiveDirectory {
  readonly type: 'directory'
  readonly path: string
  readonly mode: number
  readonly mtimeNs: bigint
}

/** A regular file; its body follows it. Mirrors Python's `ArchiveFile`. */
export interface ArchiveFile {
  readonly type: 'file'
  readonly path: string
  readonly mode: number
  readonly mtimeNs: bigint
  readonly size: number
  readonly sha256: string
}

/** A symbolic link and its literal target. Mirrors Python's `ArchiveSymlink`. */
export interface ArchiveSymlink {
  readonly type: 'symlink'
  readonly path: string
  readonly target: string
}

/** A path the receiver deletes. Mirrors Python's `ArchiveRemove`. */
export interface ArchiveRemove {
  readonly type: 'remove'
  readonly path: string
}

/** One record between the control record and the end. Mirrors Python's `ArchiveEntry`. */
export type ArchiveEntry = ArchiveDirectory | ArchiveFile | ArchiveSymlink | ArchiveRemove

/** The end record: the entries and body bytes before it and the archive's digest. Mirrors Python's `ArchiveEnd`. */
export interface ArchiveEnd {
  readonly type: 'end'
  readonly count: number
  readonly bytes: number
  readonly sha256: string
}

/** The next bytes of the file entry before it. Mirrors Python's `ArchiveBody`. */
export interface ArchiveBody {
  readonly type: 'body'
  readonly data: Uint8Array
}

/**
 * What a decoded archive yields, in order: its control record, each entry
 * with a file's body as `ArchiveBody` chunks after it, then its end. A
 * body's bytes are checked against its digest only once decoding finishes,
 * so a reader keeps what it reads provisional until the end arrives and
 * the generator returns. Mirrors Python's `ArchiveEvent`.
 */
export type ArchiveEvent = ArchiveControl | ArchiveEntry | ArchiveBody | ArchiveEnd

/** An entry to encode and, for a file, its body. Mirrors Python's `ArchiveRecord`. */
export interface ArchiveRecord {
  readonly entry: ArchiveEntry
  readonly body?: Uint8Array | AsyncIterable<Uint8Array>
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

// The longest name, in UTF-8 bytes, a Linux replica holds (NAME_MAX).
const REPLICA_NAME_BYTES = 255

// The longest link target, in UTF-8 bytes, a Linux replica holds (PATH_MAX
// less its NUL).
const REPLICA_TARGET_BYTES = 4095

function utf8Bytes(text: string): number {
  return encoder.encode(text).byteLength
}

/**
 * Whether a sync archive and the replica it hydrates can carry the path
 * `names` spell from the database's root: each name non-empty, not `.` or
 * `..`, free of NUL and at most 255 UTF-8 bytes, and the whole at most
 * `ARCHIVE_PATH_BYTES`. Mirrors Python's `fits_archive`.
 */
export function fitsArchive(names: readonly string[]): boolean {
  return (
    utf8Bytes(names.join('/')) <= ARCHIVE_PATH_BYTES &&
    names.every(
      (name) =>
        name !== '' &&
        name !== '.' &&
        name !== '..' &&
        !name.includes('\0') &&
        utf8Bytes(name) <= REPLICA_NAME_BYTES,
    )
  )
}

/**
 * Whether a replica can hold a link to `target`: one that is not empty and
 * is at most 4095 UTF-8 bytes. Mirrors Python's `fits_link_target`.
 */
export function fitsLinkTarget(target: string): boolean {
  return target !== '' && utf8Bytes(target) <= REPLICA_TARGET_BYTES
}

function refusalOf(err: unknown): unknown {
  if (err instanceof StreamRefusal && err.message.startsWith('msync: ')) {
    return new SyncArchiveError(err.message.slice('msync: '.length))
  }
  return err
}

function controlOf(header: Record<string, string | number | null>): ArchiveControl {
  return {
    type: 'control',
    purpose: header.purpose as ArchivePurpose,
    root: String(header.root),
    incarnation: String(header.incarnation),
    epoch: header.epoch === null ? null : Number(header.epoch),
    attempt: header.attempt === null ? null : String(header.attempt),
    base: header.base === null ? null : Number(header.base),
    target: header.target === null ? null : Number(header.target),
  }
}

function entryOf(header: Record<string, string | number | null>): ArchiveEntry {
  const path = String(header.path)
  switch (header.type) {
    case 'directory':
      return {
        type: 'directory',
        path,
        mode: Number(header.mode),
        mtimeNs: BigInt(String(header.mtimeNs)),
      }
    case 'file':
      return {
        type: 'file',
        path,
        mode: Number(header.mode),
        mtimeNs: BigInt(String(header.mtimeNs)),
        size: Number(header.size),
        sha256: String(header.sha256),
      }
    case 'symlink':
      return { type: 'symlink', path, target: String(header.target) }
    default:
      return { type: 'remove', path }
  }
}

/**
 * Feed `chunk` to the decoder in one call and return its events, each
 * body copied out of `chunk` at the range the decoder named, before any is
 * yielded. A chunk on a shared buffer is copied first, so the bytes the
 * decoder checked are the bytes the bodies hold.
 */
function eventsIn(stream: OpenStream, chunk: Uint8Array): ArchiveEvent[] {
  const held = chunk.buffer instanceof ArrayBuffer ? chunk : new Uint8Array(chunk)
  const headers = JSON.parse(decoder.decode(stream.feedWindow(held))) as Record<
    string,
    string | number | null
  >[]
  return headers.map((header): ArchiveEvent => {
    switch (header.type) {
      case 'control':
        return controlOf(header)
      case 'body': {
        const offset = Number(header.offset)
        return {
          type: 'body',
          data: new Uint8Array(held.subarray(offset, offset + Number(header.length))),
        }
      }
      case 'end':
        return {
          type: 'end',
          count: Number(header.count),
          bytes: Number(header.bytes),
          sha256: String(header.sha256),
        }
      default:
        return entryOf(header)
    }
  })
}

/**
 * Decode an `MSYNC1` archive, checked by the guest's rules: canonical
 * headers, path order, parents, limits and every digest. A refusal throws
 * `SyncArchiveError` with the rule it broke. Once the whole archive has
 * passed, `onDigest` receives its SHA-256, the transfer digest, before the
 * generator returns. Mirrors Python's `decode_archive`.
 *
 * @param source the archive's bytes
 * @param onDigest receives the archive's SHA-256 once it has decoded whole
 */
export async function* decodeArchive(
  source: Uint8Array | AsyncIterable<Uint8Array>,
  onDigest?: (sha256: string) => void,
): AsyncGenerator<ArchiveEvent> {
  const stream = await openStream('msync_decode', {})
  try {
    for await (const chunk of chunks(source)) {
      for (const event of eventsIn(stream, chunk)) yield event
    }
    const digest = decoder.decode(stream.finish())
    onDigest?.(digest)
  } catch (err) {
    throw refusalOf(err)
  } finally {
    await closeStream(stream)
  }
}

function headerOf(entry: ArchiveEntry): Record<string, string | number> {
  switch (entry.type) {
    case 'directory':
      return { ...entry, mtimeNs: entry.mtimeNs.toString() }
    case 'file':
      return { ...entry, mtimeNs: entry.mtimeNs.toString() }
    default:
      return { ...entry }
  }
}

/** `msync_encode`'s input for one JSON header per call, the control record first. */
const HEADER_INPUT = 0

/** `msync_encode`'s input for the next bytes of the current file's body. */
const BODY_INPUT = 1

function headerBytes(header: Record<string, string | number | null>): Uint8Array {
  return encoder.encode(
    JSON.stringify(header, (_key, value: unknown) => {
      if (typeof value === 'number' && !Number.isFinite(value)) throw new SyncArchiveError('field')
      return value
    }),
  )
}

/**
 * A record's header, then its body a piece at a time: each piece is copied
 * before the encoder checks it, so the bytes yielded are the bytes it
 * checked whatever the producer does with its buffer afterwards.
 */
async function* recordBytes(
  stream: OpenStream,
  record: ArchiveRecord,
  budget: YieldBudget,
): AsyncGenerator<Uint8Array> {
  yield stream.feedInput(HEADER_INPUT, headerBytes(headerOf(record.entry)))
  let remaining = record.entry.type === 'file' ? record.entry.size : 0
  const body = record.body
  if (body instanceof Uint8Array && body.byteLength !== remaining)
    throw new SyncArchiveError('size')
  for await (const chunk of body instanceof Uint8Array ? [body] : (body ?? [])) {
    const turn = budget.run()
    if (turn !== undefined) await turn
    remaining -= chunk.byteLength
    if (remaining < 0) throw new SyncArchiveError('size')
    for (let offset = 0; offset < chunk.byteLength; offset += CHUNK_SIZE) {
      const pieceTurn = budget.run()
      if (pieceTurn !== undefined) await pieceTurn
      const piece = new Uint8Array(chunk.subarray(offset, offset + CHUNK_SIZE))
      stream.feedInput(BODY_INPUT, piece)
      yield piece
    }
  }
  if (remaining !== 0) throw new SyncArchiveError('size')
}

/**
 * Encode an `MSYNC1` archive from its control record and entries, in path
 * order, each file's body after it, held to the same rules a decoder
 * checks. A refusal throws `SyncArchiveError` with the rule it broke.
 * Mirrors Python's `encode_archive`.
 *
 * @param control the archive's first record
 * @param records its entries, each file's with its body
 */
export async function* encodeArchive(
  control: ArchiveControl,
  records: Iterable<ArchiveRecord> | AsyncIterable<ArchiveRecord>,
): AsyncGenerator<Uint8Array> {
  const stream = await openStream('msync_encode', {})
  const budget = new YieldBudget()
  try {
    yield stream.feedInput(HEADER_INPUT, headerBytes({ ...control }))
    for await (const record of records) {
      const turn = budget.run()
      if (turn !== undefined) await turn
      yield* recordBytes(stream, record, budget)
    }
    yield stream.finish()
  } catch (err) {
    throw refusalOf(err)
  } finally {
    await closeStream(stream)
  }
}
