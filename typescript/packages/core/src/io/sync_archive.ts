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
import { runStream } from '../rs/stream.ts'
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
 * Decode an `MSYNC1` archive, checked by the guest's rules: canonical
 * headers, path order, parents, limits and every digest. A refusal throws
 * `SyncArchiveError` with the rule it broke. Mirrors Python's `decode_archive`.
 *
 * @param source the archive's bytes
 */
export async function* decodeArchive(
  source: Uint8Array | AsyncIterable<Uint8Array>,
): AsyncGenerator<ArchiveEvent> {
  let pending = new Uint8Array()
  let body = 0
  let first = true
  try {
    for await (const chunk of runStream('msync_decode', {}, source)) {
      let at = 0
      while (at < chunk.byteLength) {
        if (body > 0) {
          const take = Math.min(body, chunk.byteLength - at)
          yield { type: 'body', data: chunk.slice(at, at + take) }
          body -= take
          at += take
          continue
        }
        const joined = new Uint8Array(pending.byteLength + chunk.byteLength - at)
        joined.set(pending)
        joined.set(chunk.subarray(at), pending.byteLength)
        at = chunk.byteLength
        let used = 0
        while (body === 0 && joined.byteLength - used >= 4) {
          const length = new DataView(joined.buffer, joined.byteOffset + used, 4).getUint32(0)
          if (joined.byteLength - used - 4 < length) break
          const header = JSON.parse(
            decoder.decode(joined.subarray(used + 4, used + 4 + length)),
          ) as Record<string, string | number | null>
          used += 4 + length
          if (first) {
            first = false
            yield controlOf(header)
          } else if (header.type === 'end') {
            yield {
              type: 'end',
              count: Number(header.count),
              bytes: Number(header.bytes),
              sha256: String(header.sha256),
            }
          } else {
            const entry = entryOf(header)
            yield entry
            if (entry.type === 'file') body = entry.size
          }
          if (body > 0) {
            const take = Math.min(body, joined.byteLength - used)
            if (take > 0) yield { type: 'body', data: joined.slice(used, used + take) }
            body -= take
            used += take
          }
        }
        pending = joined.slice(used)
      }
    }
  } catch (err) {
    throw refusalOf(err)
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

function framed(header: Record<string, string | number | null>): Uint8Array {
  const text = encoder.encode(
    JSON.stringify(header, (_key, value: unknown) => {
      if (typeof value === 'number' && !Number.isFinite(value)) throw new SyncArchiveError('field')
      return value
    }),
  )
  const out = new Uint8Array(4 + text.byteLength)
  new DataView(out.buffer).setUint32(0, text.byteLength)
  out.set(text, 4)
  return out
}

async function* framing(
  control: ArchiveControl,
  records: Iterable<ArchiveRecord> | AsyncIterable<ArchiveRecord>,
): AsyncGenerator<Uint8Array> {
  yield framed({ ...control })
  for await (const record of records) yield* recordBytes(record)
}

async function* recordBytes(record: ArchiveRecord): AsyncGenerator<Uint8Array> {
  yield framed(headerOf(record.entry))
  let remaining = record.entry.type === 'file' ? record.entry.size : 0
  const body = record.body
  if (body instanceof Uint8Array) {
    if (body.byteLength !== remaining) throw new SyncArchiveError('size')
    if (body.byteLength > 0) yield body
    return
  }
  if (body !== undefined) {
    const budget = new YieldBudget()
    for await (const chunk of body) {
      const turn = budget.run()
      if (turn !== undefined) await turn
      remaining -= chunk.byteLength
      if (remaining < 0) throw new SyncArchiveError('size')
      if (chunk.byteLength > 0) yield chunk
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
  try {
    yield* runStream('msync_encode', {}, framing(control, records))
  } catch (err) {
    throw refusalOf(err)
  }
}
