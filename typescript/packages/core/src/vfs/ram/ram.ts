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

import { RAMAccessor } from '../../accessor/ram.ts'
import type { ByteSource } from '../../io/types.ts'
import { FileType, VFSName } from '../../types.ts'
import { BaseVFS } from '../base.ts'
import { type StorageUsage, storageUsage } from '../capacity.ts'
import { LOCAL_WALK_LIMIT } from '../constants.ts'
import { RAMFiles, RAMStore, type RAMAttrs } from './store.ts'
import type { CapacityResult, PathSpec, FileStat, SetAttrFields } from '../../types.ts'
import type { Handed } from '../types.ts'
import { readdir as ramReaddir } from '../../core/ram/fs/readdir.ts'
import { read as devAwareRead } from '../../core/dev/fs/read.ts'
import { stat as devAwareStat } from '../../core/dev/fs/stat.ts'
import { exists as ramExists } from '../../core/ram/fs/exists.ts'
import { batchWrite as ramBatchWrite, write as ramWrite } from '../../core/ram/fs/write.ts'
import { pwrite as ramPwrite } from '../../core/ram/fs/pwrite.ts'
import { create as ramCreate } from '../../core/ram/fs/create.ts'
import { mkdir as ramMkdir } from '../../core/ram/fs/mkdir.ts'
import { unlink as ramUnlink } from '../../core/ram/fs/unlink.ts'
import { rmdir as ramRmdir } from '../../core/ram/fs/rmdir.ts'
import { rmR as ramRmR } from '../../core/ram/fs/rm.ts'
import { rename as ramRename } from '../../core/ram/fs/rename.ts'
import { copy as ramCopy } from '../../core/ram/fs/copy.ts'
import { truncate as ramTruncate } from '../../core/ram/fs/truncate.ts'
import { setAttrs as ramSetAttrs } from '../../core/ram/fs/set_attrs.ts'
import { readTree as ramReadTree } from '../../core/ram/fs/readdir.ts'

export interface RAMVFSOptions {
  /** The most bytes the store may hold: a size like `100MB` or a count of
   * bytes; left out or null, no limit. Every mount of the store shares it. */
  capacity?: number | string | null
}

export interface RAMVFSState {
  type: string
  config?: { capacity?: number }
  files?: Record<string, Uint8Array>
  dirs?: string[]
  modified?: Record<string, string>
  attrs?: Record<string, RAMAttrs>
  /** The store's last stamp, in nanoseconds, so a loaded store stamps
   * past every write the saved one dated. */
  stamp?: string
}

export class RAMVFS extends BaseVFS {
  override readonly name = VFSName.RAM
  override readonly cachesReads: boolean = false
  // byte store: stat() sizes every file from metadata
  override readonly sizesAlwaysKnown: boolean = true
  override readonly soleWriter: boolean = true
  override readonly indexTtl: number = 0
  override readonly usage: StorageUsage | null
  readonly store: RAMStore
  override readonly accessor: RAMAccessor
  override readonly readsRanges: boolean = true

  override readonly local: boolean = true
  override readonly byteNames: boolean = true

  override walkLimit: number = LOCAL_WALK_LIMIT

  /** @throws VFSConfigError when `capacity` is not a size. */
  constructor(options: RAMVFSOptions = {}) {
    super()
    this.usage = storageUsage(this.name, options.capacity, 0)
    this.store = new RAMStore(this.usage)
    this.accessor = new RAMAccessor(this.store)
  }

  /**
   * The bytes the store's files hold, which count against the `max_memory`
   * of each workspace the store is mounted in; 0 for a table that keeps none,
   * as `/dev`'s devices and pipes. Mirrors Python's `held`.
   */
  get held(): number {
    const files = this.accessor.store.files
    return files instanceof RAMFiles ? files.held : 0
  }

  override readTree(path: PathSpec, handed?: Handed): Promise<Map<string, FileStat> | null> {
    return ramReadTree(this.accessor, path, handed?.limit)
  }

  override listingStatVersion(): number | null {
    return this.stat === RAMVFS.prototype.stat ? 0 : null
  }

  override readdir(path: PathSpec): Promise<FileStat[]> {
    return ramReaddir(this.accessor, path)
  }

  override listedStat(row: FileStat): FileStat | null {
    // A restored file can imply a missing parent in readdir. Only a
    // directory present in the store has a link count from keyStat.
    if (row.type === FileType.DIRECTORY && row.nlink === null) return null
    return super.listedStat(row)
  }

  override read(
    path: PathSpec,
    _handed?: Handed,
    offset = 0,
    size: number | null = null,
    signal?: AbortSignal,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    return devAwareRead(this.accessor, path, offset, size, signal)
  }

  override stat(path: PathSpec): Promise<FileStat> {
    return devAwareStat(this.accessor, path)
  }

  override exists(path: PathSpec): Promise<boolean> {
    return ramExists(this.accessor, path)
  }

  override write(
    path: PathSpec,
    data: ByteSource,
    signal?: AbortSignal,
    _handed?: Handed,
    atomic = false,
  ): Promise<void> {
    return ramWrite(this.accessor, path, data, false, signal, atomic)
  }

  override append(
    path: PathSpec,
    data: ByteSource,
    _handed?: Handed,
    signal?: AbortSignal,
  ): Promise<void> {
    return ramWrite(this.accessor, path, data, true, signal)
  }

  override batchWrite(files: readonly (readonly [PathSpec, Uint8Array])[]): Promise<void> {
    return ramBatchWrite(this.accessor, files)
  }

  override pwrite(
    path: PathSpec,
    data: Uint8Array,
    offset: number,
    _handed?: Handed,
    signal?: AbortSignal,
  ): Promise<void> {
    return ramPwrite(this.accessor, path, data, offset, signal)
  }

  override create(path: PathSpec): Promise<void> {
    return ramCreate(this.accessor, path)
  }

  override mkdir(path: PathSpec, parents = false): Promise<void> {
    return ramMkdir(this.accessor, path, parents)
  }

  override unlink(path: PathSpec): Promise<void> {
    return ramUnlink(this.accessor, path)
  }

  override rmdir(path: PathSpec): Promise<void> {
    return ramRmdir(this.accessor, path)
  }

  override rmR(path: PathSpec): Promise<void> {
    return ramRmR(this.accessor, path)
  }

  override rename(src: PathSpec, dst: PathSpec): Promise<void> {
    return ramRename(this.accessor, src, dst)
  }

  override copy(src: PathSpec, dst: PathSpec, signal?: AbortSignal): Promise<void> {
    return ramCopy(this.accessor, src, dst, signal)
  }

  override truncate(path: PathSpec, length: number, noCreate = false): Promise<void> {
    return ramTruncate(this.accessor, path, length, noCreate)
  }

  override setattr(
    path: PathSpec,
    fields: SetAttrFields,
  ): Promise<Record<string, number | string>> {
    return ramSetAttrs(this.accessor, path, fields)
  }

  override getState(): RAMVFSState {
    const files: Record<string, Uint8Array> = {}
    for (const [k, v] of this.store.files) files[k] = v
    const modified: Record<string, string> = {}
    for (const [k, v] of this.store.modified) modified[k] = v
    const attrs: Record<string, RAMAttrs> = {}
    for (const [k, v] of this.store.attrs) attrs[k] = { ...v }
    return {
      type: this.name,
      ...(this.usage !== null ? { config: { capacity: this.usage.limit } } : {}),
      files,
      dirs: [...this.store.dirs],
      modified,
      attrs,
      stamp: this.store.stamp.toString(),
    }
  }

  override loadState(state: RAMVFSState): void {
    this.store.files.clear()
    for (const [k, v] of Object.entries(state.files ?? {})) this.store.files.set(k, v)
    this.store.dirs.clear()
    this.store.dirs.add('/')
    for (const d of state.dirs ?? []) this.store.dirs.add(d)
    this.store.modified.clear()
    for (const [k, v] of Object.entries(state.modified ?? {})) this.store.modified.set(k, v)
    this.store.attrs.clear()
    for (const [k, v] of Object.entries(state.attrs ?? {})) this.store.attrs.set(k, { ...v })
    this.store.stamp = BigInt(state.stamp ?? '0')
  }

  /** df's QUOTA row for a capped store; the base UNKNOWN otherwise. Mirrors
   * Python's. */
  override capacity(): Promise<CapacityResult> {
    return this.usage !== null ? Promise.resolve(this.usage.report()) : super.capacity()
  }
}
