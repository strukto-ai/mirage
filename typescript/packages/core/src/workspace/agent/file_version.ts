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

import { fsError, isAborting } from '../../errors/fs.ts'
import { posixPhrase } from '../../errors/posix.ts'
import { type Files, readerOf } from '../files.ts'
import { posixNormpath, resolvePath } from '../../utils/path.ts'
import { encodeBase64 } from '../../utils/base64.ts'
import { getLogger } from '../../utils/log.ts'
import { runWithMemory } from '../../io/memory.ts'
import { READ_BYTES } from './constants.ts'
import { ReadTooLongError } from './errors.ts'
import { heldLines, wholeOrStream } from './io_text.ts'

const logger = getLogger('mirage.workspace.agent.file_version')

/**
 * Version stamp for one file's stored bytes.
 *
 * @param content The bytes to stamp.
 * @returns A base64url digest, matching the Python tracker's stamp.
 */
export async function fingerprint(content: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', content as Uint8Array<ArrayBuffer>)
  return encodeBase64(new Uint8Array(digest))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
}

async function readBytes(vfs: Files, path: string): Promise<Uint8Array> {
  return (await vfs.read(path, { raw: true })).slice()
}

/** What a read brought back: all of a file, or only the lines asked for, if they fit. */
interface Fetched {
  data: Uint8Array
  whole: boolean
  refused?: string
}

export class FileVersionTracker {
  private readonly readVersions = new Map<string, string>()
  private readonly writes = new Map<string, number>()
  private readonly fullVersions = new Map<string, string>()
  private readonly tooLong = new Set<string>()

  /**
   * @param vfs The file API to read and write through, run as the
   *   session whose reads are tracked.
   * @param enabled False serves every call unchecked.
   */
  constructor(
    readonly vfs: Files,
    private readonly enabled = true,
  ) {}

  /**
   * This tracker read and written through `vfs`: one call's own view of
   * the session's files, which records what it sees where every other
   * call of the session finds it.
   */
  through(vfs: Files): FileVersionTracker {
    return Object.create(this, { vfs: { value: vfs } }) as FileVersionTracker
  }

  // The stamp key for a path: one key per file, not per spelling.
  // readFile and writeFile follow the namespace symlink table, so
  // `/alias` and `/target` are the same file. Keying by the caller's
  // spelling would give each its own stamp, and an edit that arrived
  // through the other name would find no prior version and skip the
  // staleness check entirely. The dots go after the links they sit behind,
  // so `/w/./a.txt` and `/w/a.txt` share a stamp while `link/..` climbs from
  // where the link leads.
  key(path: string): string {
    const reader = readerOf(this.vfs)
    if (!reader.linked) return resolvePath(path, '/')
    const inner = posixNormpath(reader.follow(path))
    return posixNormpath(reader.follow(resolvePath(inner, '/')))
  }

  private async currentVersion(path: string): Promise<string | null> {
    if (!(await this.vfs.exists(path))) return null
    return fingerprint(await readBytes(this.vfs, path))
  }

  private async assertVersion(
    path: string,
    key: string,
    editVersion: string | undefined,
  ): Promise<void> {
    const expected = editVersion ?? this.readVersions.get(key)
    const incomplete = editVersion === undefined && this.fullVersions.get(key) !== expected
    // With no version, a read running beside this write may have found the
    // file too long to show whole.
    const stale =
      expected === undefined
        ? this.tooLong.has(key) && (await this.vfs.exists(path))
        : incomplete || (await this.currentVersion(path)) !== expected
    if (stale) {
      // The tool adapters pass the message on whole, so it says what happened.
      throw fsError(path, 'STALE_WRITE', `${path}: ${posixPhrase('STALE_WRITE')}`)
    }
  }

  // Stamp what a later read will return, not the bytes handed in. A
  // mount that does not store writes verbatim answers with something
  // else, so stamping the input would make the very next write or edit
  // look stale with nobody having touched the file.
  private async recordWrite(
    path: string,
    key: string,
    editVersion: string | undefined,
  ): Promise<void> {
    if (!this.enabled) return
    this.writes.set(key, (this.writes.get(key) ?? 0) + 1)
    if (editVersion === undefined) this.tooLong.delete(key)
    const version = await this.currentVersion(path)
    if (version === null) {
      this.readVersions.delete(key)
      this.fullVersions.delete(key)
    } else {
      this.readVersions.set(key, version)
      if (editVersion === undefined || this.fullVersions.get(key) === editVersion) {
        this.fullVersions.set(key, version)
      }
    }
  }

  /**
   * Whether a write may overwrite the file: the agent was shown all of it,
   * or wrote all of it, since this tracker started, or nothing is checked.
   * A read of a few lines does not count, so a write never replaces lines
   * the agent did not see.
   */
  hasRead(path: string): boolean {
    if (!this.enabled) return true
    const key = this.key(path)
    const version = this.fullVersions.get(key)
    return version !== undefined && version === this.readVersions.get(key)
  }

  /** Whether the last read of the file found it too long to be shown whole. */
  readTooLong(path: string): boolean {
    return this.tooLong.has(this.key(path))
  }

  /** Read all of a file, and record what the agent was shown. */
  read(path: string): Promise<Fetched & { markSeen: () => void }> {
    return this.record(path, async () => ({ data: await readBytes(this.vfs, path), whole: true }))
  }

  /**
   * Read a file for `limit` of its lines past the first `skip`: all of it, as
   * `read` does, or only those lines when it is longer than `READ_BYTES`. The
   * agent then holds no version of it, so an edit goes by the file as it is
   * and a write over it is refused.
   */
  readLines(
    path: string,
    skip: number,
    limit: number,
  ): Promise<Fetched & { markSeen: () => void }> {
    const fetch = async (): Promise<Fetched> => {
      const long = !this.enabled || (await this.knownLong(path))
      const source = await this.vfs.read(path, { raw: true, stream: true })
      const found = long ? source : await wholeOrStream(source)
      if (found instanceof Uint8Array) return { data: found, whole: true }
      try {
        const data = await heldLines(found, skip, limit)
        // Fewer lines than asked for, from the first: that was the whole file,
        // whatever size it was said to have.
        const ends = (): number => data.reduce((count, byte) => count + (byte === 10 ? 1 : 0), 0)
        return { data, whole: skip === 0 && ends() < limit }
      } catch (err) {
        if (!(err instanceof ReadTooLongError)) throw err
        return { data: new Uint8Array(), whole: false, refused: err.message }
      }
    }
    return this.record(path, () => runWithMemory(readerOf(this.vfs).memory, fetch))
  }

  // A size the mount can't tell, or tells too late, is found by reading.
  private async knownLong(path: string): Promise<boolean> {
    try {
      const { size } = await this.vfs.stat(path)
      return size !== null && size > READ_BYTES
    } catch (err) {
      if (isAborting(err)) throw err
      logger.debug?.(`sizing ${path} before its read failed: ${String(err)}`)
      return false
    }
  }

  // The bytes a read fetched may predate a write that lands while it is
  // in flight, so such a read fetches once more: the agent is never shown
  // bytes older than a write it already saw finish. A write that lands
  // during the second fetch too leaves the stamp of what was shown, and
  // the next write is refused as stale.
  private async record(
    path: string,
    fetch: () => Promise<Fetched>,
  ): Promise<Fetched & { markSeen: () => void }> {
    const key = this.key(path)
    const writes = this.writes.get(key)
    const stampOf = ({ data, whole }: Fetched) => (whole ? fingerprint(data) : undefined)
    let found = await fetch()
    let version: string | undefined
    if (this.enabled) {
      version = await stampOf(found)
      if (this.writes.get(key) !== writes) {
        found = await fetch()
        version = await stampOf(found)
      }
      if (version === undefined) {
        this.readVersions.delete(key)
        this.fullVersions.delete(key)
        this.tooLong.add(key)
      } else {
        this.readVersions.set(key, version)
        this.tooLong.delete(key)
      }
    }
    if (found.refused !== undefined) throw new ReadTooLongError(found.refused)
    const markSeen = (): void => {
      if (version !== undefined && this.readVersions.get(key) === version) {
        this.fullVersions.set(key, version)
      }
    }
    return { ...found, markSeen }
  }

  async readForEdit(path: string, edits: Map<string, string>): Promise<string> {
    const key = this.key(path)
    const content = await readBytes(this.vfs, path)
    const version = this.enabled ? await fingerprint(content) : undefined
    const readVersion = this.readVersions.get(key)
    if (readVersion !== undefined && readVersion !== version) {
      throw fsError(path, 'STALE_WRITE', `${path}: ${posixPhrase('STALE_WRITE')}`)
    }
    try {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content)
      if (version !== undefined) edits.set(key, version)
      return text
    } catch (err) {
      if (!(err instanceof TypeError)) throw err
      throw new Error(`file '${path}' is not valid UTF-8`, { cause: err })
    }
  }

  /**
   * Write files, one or several, refusing all of them when any moved since
   * it was read: every stamp is checked before any file is written. The
   * files then go through `Files.batchWrite`, so a store that writes a batch
   * lands them together, and each file written is stamped with what a later
   * read returns. A file whose stamp cannot be read back is still answered as
   * written; it keeps the stamps it had, so the next write or edit of it asks
   * for a fresh read. When editing, consume the stamps from this batch's
   * `readForEdit` calls before any I/O. Resolves one answer
   * per file, in order: null for a file written, else why it was not. Mirrors
   * Python's `batch_write`.
   */
  async batchWrite(
    files: readonly (readonly [string, string])[],
    edits?: Map<string, string>,
  ): Promise<(Error | null)[]> {
    const pending = files.map(([path]) => {
      const key = this.key(path)
      const version = edits?.get(key)
      if (this.enabled && edits !== undefined && version === undefined) {
        throw fsError(path, 'STALE_WRITE', `${path}: ${posixPhrase('STALE_WRITE')}`)
      }
      edits?.delete(key)
      return [path, key, version] as const
    })
    if (this.enabled) {
      for (const [path, key, version] of pending) {
        await this.assertVersion(path, key, version)
      }
    }
    const encoder = new TextEncoder()
    const failures = await this.vfs.batchWrite(
      files.map(([path, content]) => [path, encoder.encode(content)] as const),
    )
    for (const [i, [path, key, version]] of pending.entries()) {
      if (failures[i] !== null) continue
      try {
        await this.recordWrite(path, key, version)
      } catch (err) {
        logger.debug?.(`stamping ${path} after its write failed: ${String(err)}`)
      }
    }
    return failures
  }
}
