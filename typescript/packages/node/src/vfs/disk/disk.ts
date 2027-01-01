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

import type { ByteSource } from '@struktoai/mirage-core/io/types'
import type {
  CapacityResult,
  DirListing,
  FileEntry,
  FileSearchQuery,
  FileStat,
  SetAttrFields,
} from '@struktoai/mirage-core/types'
import { CapacityState, ListingVersion, PathSpec, VFSName } from '@struktoai/mirage-core/types'
import { VFS } from '@struktoai/mirage-core/vfs/base'
import {
  type Charge,
  type StorageUsage,
  charge,
  storageUsage,
} from '@struktoai/mirage-core/vfs/capacity'
import { LOCAL_WALK_LIMIT } from '@struktoai/mirage-core/vfs/constants'
import { VFSConfigError } from '@struktoai/mirage-core/vfs/errors'
import type { FileSearchControls, Handed, ReadDirOptions } from '@struktoai/mirage-core/vfs/types'
import { HostFile, type VFSStateBase } from '@struktoai/mirage-core/vfs/types'
import { createWriteStream, mkdirSync, realpathSync } from 'node:fs'
import { chmod, stat as fsStat, statfs as fsStatfs, mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pipeline } from 'node:stream/promises'
import { DiskState } from '../../core/disk/client.ts'
import { count, isCounted, sizeOf } from '../../core/disk/fs/capacity.ts'
import { copy as diskCopy } from '../../core/disk/fs/copy.ts'
import { create as diskCreate } from '../../core/disk/fs/create.ts'
import { exists as diskExists } from '../../core/disk/fs/exists.ts'
import { mkdir as diskMkdir } from '../../core/disk/fs/mkdir.ts'
import { pwrite as diskPwrite } from '../../core/disk/fs/pwrite.ts'
import { read as diskRead, batchRead as diskBatchRead } from '../../core/disk/fs/read.ts'
import { readdir as diskReaddir } from '../../core/disk/fs/readdir.ts'
import { rename as diskRename } from '../../core/disk/fs/rename.ts'
import { rmR as diskRmR } from '../../core/disk/fs/rm.ts'
import { rmdir as diskRmdir } from '../../core/disk/fs/rmdir.ts'
import { searchFiles as diskSearchFiles } from '../../core/disk/search.ts'
import { setAttrs as diskSetAttrs } from '../../core/disk/fs/set_attrs.ts'
import { stat as diskStat } from '../../core/disk/fs/stat.ts'
import { readStream as diskStream } from '../../core/disk/fs/stream.ts'
import { truncate as diskTruncate } from '../../core/disk/fs/truncate.ts'
import { unlink as diskUnlink } from '../../core/disk/fs/unlink.ts'
import { openRegular, readEntries, resolveInside } from '../../core/disk/utils.ts'
import { write as diskWrite } from '../../core/disk/fs/write.ts'

export interface DiskVFSOptions {
  root: string
  // Store each listing at its folder's version. Folder versions assume a
  // local POSIX filesystem; turn them off for an NFS, SMB or FUSE root, whose
  // change times may not move with the folder's entries.
  folderVersions?: boolean
  // The most bytes the root may hold: a size like `100MB` or a count of
  // bytes. Counted at the first write or `df`, and again after a write past
  // mirage (a native program).
  capacity?: number | string | null
}

export interface DiskVFSState {
  type: string
  config?: { root: string; folderVersions: boolean; capacity?: number }
  /**
   * Each file as bytes, or by its host path, read by whoever consumes the
   * state (a snapshot tar, a copy).
   */
  files: Record<string, Uint8Array | HostFile>
  modes?: Record<string, number>
}

async function walkFiles(current: string, out: string[]): Promise<void> {
  const entries = await readEntries(current)
  for (const e of entries) {
    const child = path.join(current, e.name)
    if (e.isDirectory()) {
      await walkFiles(child, out)
    } else if (e.isFile()) {
      out.push(child)
    }
  }
}

export class DiskVFS extends VFS {
  override readonly name = VFSName.DISK
  override readonly cachesReads: boolean = false
  // byte store: stat() sizes every file from metadata
  override readonly sizesAlwaysKnown: boolean = true
  override readonly namedPipes: boolean = true
  override readonly indexTtl: number = 60
  // Each folder's listing is stored at the folder's own version (inode and
  // change times, core/disk/fs/listing_version.ts), so a fresh mount re-lists
  // only the folders that changed. An instance built with folderVersions
  // false declares NONE for itself; the initializer keeps FOLDER for the spec.
  override readonly listingVersion: ListingVersion = ListingVersion.FOLDER
  readonly root: string
  readonly folderVersions: boolean
  override walkLimit: number = LOCAL_WALK_LIMIT
  // The search reads every file below its folder (core/disk/search.ts), so a
  // folder holding more than walkLimit files is left to the walk. It answers
  // searchFiles alone: a filesContaining asked after a declined searchFiles
  // would read the same files to decline again.
  override readonly searchCoversTree: boolean = true
  override readonly unsearchable: readonly string[] = []
  override readonly client: DiskState
  override readonly usage: StorageUsage | null

  constructor(options: DiskVFSOptions) {
    let folderVersions: unknown = options.folderVersions
    if (folderVersions === undefined) folderVersions = true
    if (typeof folderVersions !== 'boolean') {
      throw new VFSConfigError('disk: folder_versions: must be a boolean')
    }
    super()
    this.folderVersions = folderVersions
    if (!folderVersions) this.listingVersion = ListingVersion.NONE
    const resolved = path.resolve(options.root)
    mkdirSync(resolved, { recursive: true })
    // Links resolved so one folder has one location; `..` collapses before links here, unlike Python.
    this.root = realpathSync(resolved)
    this.client = new DiskState(this.root, folderVersions)
    this.usage = storageUsage(this.name, options.capacity)
    this.client.usage = this.usage
  }

  private charge<T>(path: PathSpec, write: (held: Charge) => Promise<T>): Promise<T> {
    return charge(
      this.usage,
      path,
      (p) => sizeOf(this.client, p),
      () => count(this.client),
      write,
    )
  }

  // The resolved root is the storage: two DiskVFS instances on one resolved
  // directory are one store.
  override storageLocation(): string {
    return `${this.name}:${this.root}`
  }

  // A real filesystem reports real numbers (QUOTA). GNU df: used counts
  // reserved blocks (blocks - bfree), available excludes them (bavail).
  override async capacity(): Promise<CapacityResult> {
    if (this.usage !== null) {
      // Counted afresh, so a write past mirage shows.
      this.usage.stale()
      await this.usage.counted(() => count(this.client))
      return this.usage.report()
    }
    const st = await fsStatfs(this.root)
    const bsize = st.bsize
    return {
      state: CapacityState.QUOTA,
      total: st.blocks * bsize,
      used: (st.blocks - st.bfree) * bsize,
      available: st.bavail * bsize,
      inodes: st.files,
      inodesUsed: st.files - st.ffree,
      inodesFree: st.ffree,
    }
  }

  override readonly readsRanges: boolean = true

  override readonly local: boolean = true

  override supportsMetadataProjection(): boolean {
    return this.stat === DiskVFS.prototype.stat && this.readdir === DiskVFS.prototype.readdir
  }

  override listingStatVersion(): number | null {
    return this.stat === DiskVFS.prototype.stat ? 0 : null
  }

  override readdir(path: PathSpec, options?: ReadDirOptions): Promise<DirListing> {
    return diskReaddir(this.client, path, options?.metadataFields)
  }

  override read(
    path: PathSpec,
    _handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    if (offset === 0 && size === null) return diskStream(this.client, path)
    return diskRead(this.client, path, offset, size)
  }

  override batchRead(
    paths: PathSpec[],
    limit: number,
    _handed?: readonly Handed[],
    room: number | null = null,
  ): Promise<Map<string, Uint8Array>> {
    return diskBatchRead(this.client, paths, limit, room, this.concurrentReads)
  }

  override stat(path: PathSpec, handed?: Handed): Promise<FileStat> {
    return diskStat(this.client, path, handed?.metadataFields)
  }

  override exists(path: PathSpec): Promise<boolean> {
    return diskExists(this.client, path)
  }

  override searchFiles(
    scope: PathSpec,
    query: FileSearchQuery,
    controls: FileSearchControls,
  ): Promise<AsyncIterable<FileEntry> | null> {
    return diskSearchFiles(
      this.client,
      scope,
      query,
      controls.inlineBytes,
      this.walkLimit,
      this.concurrentReads,
      controls.signal,
    )
  }

  override write(
    path: PathSpec,
    data: ByteSource,
    signal?: AbortSignal,
    _handed?: Handed,
    atomic = false,
  ): Promise<void> {
    return this.charge(path, (held) =>
      diskWrite(this.client, path, held.stream(data), false, signal, atomic),
    )
  }

  override append(
    path: PathSpec,
    data: ByteSource,
    _handed?: Handed,
    signal?: AbortSignal,
  ): Promise<void> {
    return this.charge(path, (held) =>
      diskWrite(this.client, path, held.stream(data, true), true, signal),
    )
  }

  override pwrite(path: PathSpec, data: Uint8Array, offset: number): Promise<void> {
    return this.charge(path, (held) => {
      if (data.byteLength > 0) held.growTo(offset + data.byteLength)
      return diskPwrite(this.client, path, data, offset)
    })
  }

  override create(path: PathSpec): Promise<void> {
    return this.charge(path, () => diskCreate(this.client, path))
  }

  override mkdir(path: PathSpec, parents = false): Promise<void> {
    return diskMkdir(this.client, path, parents)
  }

  override unlink(path: PathSpec): Promise<void> {
    return this.charge(path, () => diskUnlink(this.client, path))
  }

  override rmdir(path: PathSpec): Promise<void> {
    return diskRmdir(this.client, path)
  }

  override rmR(path: PathSpec): Promise<void> {
    return this.charge(path, () => diskRmR(this.client, path))
  }

  override rename(src: PathSpec, dst: PathSpec): Promise<void> {
    return this.charge(src, (source) =>
      this.charge(dst, async (target) => {
        if (this.usage !== null && (await isCounted(this.client, dst))) {
          const size = await sizeOf(this.client, src, false)
          target.growTo(Math.max(size - source.before, 0))
        }
        await diskRename(this.client, src, dst)
      }),
    )
  }

  override copy(src: PathSpec, dst: PathSpec): Promise<void> {
    return this.charge(dst, async (held) => {
      if (this.usage === null) return diskCopy(this.client, src, dst)
      held.growTo(await sizeOf(this.client, src, false))
      await diskCopy(this.client, src, dst)
      const copied = await sizeOf(this.client, dst)
      try {
        held.growTo(copied)
      } catch (err) {
        await diskTruncate(this.client, dst, held.reserved, true)
        throw err
      }
    })
  }

  override truncate(path: PathSpec, length: number, noCreate = false): Promise<void> {
    return this.charge(path, async (held) => {
      if (!noCreate || (await this.exists(path))) held.growTo(length)
      await diskTruncate(this.client, path, length, noCreate)
    })
  }

  override setattr(
    path: PathSpec,
    fields: SetAttrFields,
  ): Promise<Record<string, number | string>> {
    return diskSetAttrs(this.client, path, fields)
  }

  override isMounted(): boolean {
    return this.client.root !== ''
  }

  override async getState(): Promise<DiskVFSState> {
    await mkdir(this.root, { recursive: true })
    const files = Object.create(null) as Record<string, HostFile>
    const modes = Object.create(null) as Record<string, number>
    const fileList: string[] = []
    await walkFiles(this.root, fileList)
    for (const full of fileList) {
      const rel = path.relative(this.root, full).split(path.sep).join('/')
      // By reference: the consumer reads each file, one at a time, so
      // capturing a large tree costs no memory. It keeps the files still
      // until it has read them.
      files[rel] = new HostFile(full)
      // Capture the real inode mode: it is the base truth for disk
      // permissions (the sidecar is gone), so restore must reapply it or
      // a chmod would reset to the host umask.
      modes[rel] = (await fsStat(full)).mode & 0o7777
    }
    return {
      type: this.name,
      config: {
        root: this.root,
        folderVersions: this.folderVersions,
        ...(this.usage !== null ? { capacity: this.usage.limit } : {}),
      },
      files,
      modes,
    }
  }

  override async loadState(state: VFSStateBase & Partial<DiskVFSState>): Promise<void> {
    await mkdir(this.root, { recursive: true })
    for (const [rel, data] of Object.entries(state.files ?? {})) {
      if (path.isAbsolute(rel)) throw new Error(`snapshot path must be relative: ${rel}`)
      const full = await resolveInside(this.root, PathSpec.fromStrPath('/' + rel), rel)
      await mkdir(path.dirname(full), { recursive: true })
      // A host path (a staged restore, another disk mount's state) is
      // copied; one that already is the target (a copy over the same root)
      // is left alone.
      if (!(data instanceof HostFile)) await writeFile(full, data)
      else if (path.resolve(data.path) !== path.resolve(full)) {
        const source = await openRegular(data.path)
        await pipeline(source.createReadStream(), createWriteStream(full))
      }
      const mode = state.modes?.[rel]
      if (mode !== undefined) await chmod(full, mode)
    }
    this.usage?.stale()
  }
}
