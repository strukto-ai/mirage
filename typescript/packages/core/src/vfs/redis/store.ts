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

/** Quote a literal for a redis MATCH pattern, so a prefix holding `*?[]\` matches itself. */
export function escapeGlob(literal: string): string {
  return literal.replace(/[\\*?[\]]/g, '\\$&')
}

/** Each listed file must answer SISMEMBER 0 and EXISTS 1, in that order. */
export function confirmedFiles(paths: readonly string[], replies: readonly unknown[]): boolean {
  return (
    replies.length === 2 * paths.length &&
    paths.every((path, i) => path !== '/' && replies[2 * i] === 0 && replies[2 * i + 1] === 1)
  )
}

/**
 * The keyspace a redis mount is built on, as the ops see it.
 *
 * Every op under `core/redis/` reaches redis through this surface and
 * nothing else, so the transport is the store's business: node speaks RESP
 * over a socket, the browser speaks the Upstash REST shape over fetch, and
 * the ops cannot tell which. Paths are mount-relative and values are bytes.
 *
 * The key layout is shared by every implementation and by python, so two
 * runtimes pointed at one server serve one filesystem: `<prefix>file:<path>`
 * holds the bytes, `<prefix>dir` is the set of every directory,
 * `<prefix>modified:<path>` the ISO mtime and `<prefix>attrs:<path>` a hash
 * carrying the stat overlay.
 */
export interface RedisRestore {
  files: Record<string, Uint8Array>
  dirs: readonly string[]
  attrs: Record<string, Record<string, string>>
  modified: Record<string, string>
}

export interface RedisStoreLike {
  readonly url: string
  readonly keyPrefix: string
  getFile(path: string): Promise<Uint8Array | null>
  /**
   * The bytes of each file `paths` names, in one round trip that sizes each
   * on the server before reading it (`READ_FILES_SCRIPT`): null for one that
   * is absent or empty, longer than `limit`, or past what is left of `room`
   * (null for no bound) once the files before it took theirs.
   */
  getFiles(
    paths: readonly string[],
    limit: number,
    room: number | null,
  ): Promise<(Uint8Array | null)[]>
  /**
   * Each file's length and a byte range of it, read together in one round trip
   * so they match. The range is read only when the length is the one `lengths`
   * expects; otherwise its bytes are empty. `offset` counts from the end when
   * negative. A missing key has length 0. Optional: without it, line windows
   * are not batched.
   */
  getWindows?(
    paths: readonly string[],
    offset: number,
    size: number,
    lengths: readonly number[],
  ): Promise<[number, Uint8Array][]>
  /** A byte window, or null when the file is absent; a null `size` reads to the end. */
  getFileRange(path: string, offset: number, size: number | null): Promise<Uint8Array | null>
  setFile(path: string, data: Uint8Array): Promise<void>
  /**
   * Replace several files and stamp each `ts`, so a reader sees all of them
   * or none: in one `MULTI`/`EXEC`, or where a request cannot carry the bytes
   * (the REST shape) each file sent to a staging key first and all renamed in
   * by one transaction.
   */
  setFiles(files: readonly (readonly [string, Uint8Array])[], ts: string): Promise<void>
  /** Add bytes to the end of a file, creating it when missing (`APPEND`). */
  appendFile(path: string, data: Uint8Array): Promise<void>
  /** Write bytes at an offset, zero-filling a shorter file up to it (`SETRANGE`). */
  setFileRange(path: string, offset: number, data: Uint8Array): Promise<void>
  /**
   * An empty stage for `path`: a key beside the files that an atomic write
   * streams to, expiring `STAGE_TTL` seconds after its last block. Answers its key.
   */
  openStage(path: string): Promise<string>
  /**
   * Put the stage's expiry off and add a block to its end
   * (`APPEND_STAGE_SCRIPT`); false, with nothing added, once it expired.
   */
  appendStage(stage: string, data: Uint8Array): Promise<boolean>
  /**
   * Name the stage in the file's place at once and stamp it `ts`
   * (`COMMIT_STAGE_SCRIPT`); false, with nothing changed, once it expired or
   * holds other than the `size` bytes the writer sent it.
   */
  commitStage(stage: string, path: string, ts: string, size: number): Promise<boolean>
  dropStage(stage: string): Promise<void>
  truncateFile(path: string, length: number, modified: string, noCreate?: boolean): Promise<boolean>
  delFile(path: string): Promise<void>
  hasFile(path: string): Promise<boolean>
  /** File names in scan order, without reading directories. */
  scanFiles(prefix: string): AsyncIterable<string>
  /** Paged file and directory keys matched by literal path prefix. */
  scanPaths?(prefix: string): AsyncIterable<[string, boolean]>
  /** Every file path on the mount sorted by code point, narrowed by `prefix` when given. */
  listFiles(prefix?: string): Promise<string[]>
  fileLen(path: string): Promise<number>
  /** Sum one batch of STRLENs in a pipeline. */
  sumLengths(paths: readonly string[]): Promise<number>
  hasDir(path: string): Promise<boolean>
  addDir(path: string): Promise<void>
  removeDir(path: string): Promise<void>
  listDirs(): Promise<Set<string>>
  getModified(path: string): Promise<string | null>
  setModified(path: string, ts: string): Promise<void>
  delModified(path: string): Promise<void>
  getAttrs(path: string): Promise<Record<string, string>>
  /**
   * The attributes, length and modified time of many paths, what `getAttrs`,
   * `fileLen` and `getModified` answer for each, in one round trip where the
   * transport allows. A directory (`true`) has no length.
   */
  statMany(
    paths: readonly (readonly [string, boolean])[],
  ): Promise<[Record<string, string>, number | null, string | null][]>
  /** Check presence and type for normalized files as statAt does, in a batch. */
  confirmFiles?(paths: readonly string[]): Promise<boolean>
  /**
   * Whether a directory and a file are at `path`, and the attributes, length
   * and modified time kept under its name, what `hasDir`, `hasFile` and
   * `statMany` answer, in one round trip on one connection.
   */
  statAt(path: string): Promise<[boolean, boolean, Record<string, string>, number, string | null]>
  /** The server's `INFO memory` section, as the server prints it. */
  infoMemory(): Promise<string>
  setAttrs(path: string, fields: Record<string, string>): Promise<void>
  delAttrs(path: string): Promise<void>
  listAttrs(): Promise<Record<string, Record<string, string>>>
  listModified(): Promise<Record<string, string>>
  /**
   * Write a whole snapshot in as few round trips as the transport allows:
   * node queues everything into one MULTI, the browser pipelines the side
   * keys under the REST request cap and sends each file's bytes on its own.
   */
  restore(state: RedisRestore): Promise<void>
  /** Drop every key of this mount. */
  clear(): Promise<void>
  close(): Promise<void>
}
