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

import {
  type PathSpec,
  type StatFn,
  FileType,
  type PrimitiveCopy,
  type CopyStrategy,
} from '../../../../types.ts'
import type { DispatchFn } from '../../../../runtime/types.ts'
import { DEFAULT_UMASK } from '../../../../context/constants.ts'
import { DEFAULT_DIR_MODE, DEFAULT_FILE_MODE } from '../../../../utils/constants.ts'
import { pathExists } from '../../utils/copy.ts'
import { isFsError } from '../../../../errors/fs.ts'
import { getLogger } from '../../../../utils/log.ts'
import { asyncChain } from '../../../../io/stream.ts'
import { isPrimitiveCopy } from './types.ts'

const logger = getLogger('mirage.commands.builtin.generic.cp.attributes')

/**
 * What a copy carries from its source, set through the dispatcher from the
 * source's stat: what -p, -a and --preserve keep and, where no mode is kept,
 * the mode a new copy is made with. A file's attributes are set once its copy
 * is made. A directory's wait for the end of the line and go the deepest
 * first, so the copies made into it do not move its times again, set on the
 * way out of the directory. A field the source does not report is
 * left as the copy has it, and one the destination refuses is left too.
 * Without a kept mode, a file or directory the copy makes takes the source's
 * permission bits under the umask, as open and mkdir make it, and one that
 * stood there keeps its own; only a mode that differs from what a new one
 * shows costs a call. Mirrors Python's `Keeper`.
 */
export class Keeper {
  // Each directory made or merged into and its source, in the order met.
  readonly dirs: [PathSpec, PathSpec][] = []
  // The mode each new copy is owed, by its path.
  readonly fresh = new Map<string, number>()

  // `keep`: mode, ownership, timestamps and xattr, those asked for; `stat`,
  // the sources' stat; `dispatch`, which sets the attributes; `umask`, the
  // creation mask a new copy's mode is under, null to leave every new copy
  // as its store makes it; `defaultMode`, a new copy is owed the default mode
  // under the umask, not its source's (--no-preserve=mode).
  constructor(
    readonly keep: ReadonlySet<string>,
    readonly stat: StatFn,
    readonly dispatch: DispatchFn,
    readonly umask: number | null = null,
    readonly defaultMode = false,
  ) {}

  /**
   * Whether a copy must go entry by entry: for what this keeps, or for a
   * umask other than the default, which a store's one-call tree copy, made
   * under its own, would not apply.
   */
  get perEntry(): boolean {
    return this.keep.size > 0 || (this.umask !== null && this.umask !== DEFAULT_UMASK)
  }

  /** Note the mode a copy about to be made is owed: its source's under the
   * umask, where that is not what a new one shows and nothing stands at the
   * destination yet; `made` says the copy is a directory known to be new. */
  async prepare(src: PathSpec, dst: PathSpec, made = false): Promise<void> {
    if (this.umask === null || this.keep.has('mode')) return
    let mode: number
    try {
      const info = await this.stat(src)
      const isDir = info.type === FileType.DIRECTORY
      let bits: number
      if (this.defaultMode) bits = isDir ? 0o777 : 0o666
      else if (info.mode === null) return
      else bits = info.mode
      mode = bits & 0o777 & ~this.umask
      const shown = isDir ? DEFAULT_DIR_MODE : DEFAULT_FILE_MODE
      if (mode === shown || (!made && (await pathExists(this.stat, dst)))) return
    } catch (err) {
      if (!isFsError(err)) throw err
      logger.debug?.(`cp: mode of ${src.virtual} not read: ${String(err)}`)
      return
    }
    this.fresh.set(dst.virtual, mode)
  }

  /** Note a directory the copy made, whose attributes are set on the way out
   * of it. */
  async madeDir(src: PathSpec, dst: PathSpec): Promise<void> {
    await this.prepare(src, dst, true)
    this.dirs.push([src, dst])
  }

  /** Set a copy's kept attributes from its source, or the mode a new one is
   * owed. */
  async copied(src: PathSpec, dst: PathSpec): Promise<void> {
    const owed = this.fresh.get(dst.virtual)
    this.fresh.delete(dst.virtual)
    if (this.keep.size === 0 && owed === undefined) return
    try {
      if (owed !== undefined) await this.dispatch('setattr', dst, [], { mode: owed })
      if (this.keep.size === 0) return
      const info = await this.stat(src)
      const fields: Record<string, unknown> = {}
      if (this.keep.has('mode') && info.mode !== null) fields.mode = info.mode & 0o7777
      if (this.keep.has('ownership')) {
        fields.uid = info.uid
        fields.gid = info.gid
      }
      if (this.keep.has('timestamps')) {
        fields.mtime = info.modified
        fields.atime = info.atime
      }
      const kept = Object.fromEntries(
        Object.entries(fields).filter(
          ([, value]) => value !== null && value !== undefined && value !== '',
        ),
      )
      if (Object.keys(kept).length > 0) await this.dispatch('setattr', dst, [], kept)
      if (this.keep.has('xattr')) {
        const [names] = (await this.dispatch('listxattr', src)) as [string[], unknown]
        for (const name of names) {
          const [value] = (await this.dispatch('getxattr', src, [], { name })) as [
            Uint8Array,
            unknown,
          ]
          await this.dispatch('setxattr', dst, [], { name, value })
        }
      }
    } catch (err) {
      if (!isFsError(err)) throw err
      logger.debug?.(`cp: attributes of ${src.virtual} not kept on ${dst.virtual}: ${String(err)}`)
    }
  }

  /** Set the directories' attributes, the deepest first, a folder several
   * sources merge into from the last of them. */
  async finish(): Promise<void> {
    const done = new Set<string>()
    for (const [src, dst] of [...this.dirs].reverse()) {
      if (done.has(dst.virtual)) continue
      done.add(dst.virtual)
      await this.copied(src, dst)
    }
  }
}

// No bytes, for a copy --attributes-only makes without reading.
function nothing(_path: PathSpec): AsyncIterable<Uint8Array> {
  return asyncChain([])
}

// Make an empty file where none stands, and say whether it did; one that
// stands keeps its bytes, as --attributes-only leaves them. Mirrors Python's
// `_made_empty`.
async function madeEmpty(stat: StatFn, dispatch: DispatchFn, dst: PathSpec): Promise<boolean> {
  if (await pathExists(stat, dst)) return false
  await dispatch('write', dst, [new Uint8Array()])
  return true
}

// A copy under --attributes-only, which makes an empty file where none
// stands; its mode is the keeper's, as any new copy's is. Mirrors Python's
// `_empty_copy`.
async function emptyCopy(
  stat: StatFn,
  dispatch: DispatchFn,
  _src: PathSpec,
  dst: PathSpec,
): Promise<void> {
  await madeEmpty(stat, dispatch, dst)
}

// A primitive write under --attributes-only.
async function emptyWrite(stat: StatFn, dispatch: DispatchFn, dst: PathSpec): Promise<void> {
  await madeEmpty(stat, dispatch, dst)
}

/**
 * The copy --attributes-only makes: no bytes are read or moved, a destination
 * file that is not there is made empty with the mode a new copy gets, and
 * directories are made as any copy makes them. A primitive copy makes each
 * file through its store-to-store `copy`, which goes first, so its read and
 * write stay empty. Mirrors Python's `attributes_only`.
 */
export function attributesOnly(
  strategy: PrimitiveCopy,
  stat: StatFn,
  dispatch: DispatchFn,
): PrimitiveCopy
export function attributesOnly(
  strategy: CopyStrategy,
  stat: StatFn,
  dispatch: DispatchFn,
): CopyStrategy
export function attributesOnly(
  strategy: CopyStrategy,
  stat: StatFn,
  dispatch: DispatchFn,
): CopyStrategy {
  const copy = (src: PathSpec, dst: PathSpec): Promise<void> => emptyCopy(stat, dispatch, src, dst)
  if (isPrimitiveCopy(strategy)) {
    return {
      read: nothing,
      write: (dst: PathSpec) => emptyWrite(stat, dispatch, dst),
      mkdir: strategy.mkdir,
      readdir: strategy.readdir,
      copy,
    }
  }
  return {
    copy,
    find: strategy.find,
    ...(strategy.mkdir === undefined ? {} : { mkdir: strategy.mkdir }),
  }
}
