import { OneDriveClient, OneDriveConfig } from '../../core/onedrive/client.ts'
import { filesContaining } from '../../core/msgraph/search.ts'
import { capacity as onedriveCapacity } from '../../core/onedrive/fs/capacity.ts'
import { driveLoc } from '../../core/onedrive/transport.ts'
import { copy } from '../../core/onedrive/fs/copy.ts'
import { create } from '../../core/onedrive/fs/create.ts'
import { buildDeltaHook } from '../../core/onedrive/events.ts'
import { exists } from '../../core/onedrive/fs/exists.ts'
import { mkdir } from '../../core/onedrive/fs/mkdir.ts'
import { read } from '../../core/onedrive/fs/read.ts'
import { readdir, readTree } from '../../core/onedrive/fs/readdir.ts'
import { rename } from '../../core/onedrive/fs/rename.ts'
import { rmR } from '../../core/onedrive/fs/rm.ts'
import { rmdir } from '../../core/onedrive/fs/rmdir.ts'
import { stat } from '../../core/onedrive/fs/stat.ts'
import { readStream } from '../../core/onedrive/fs/stream.ts'
import { truncate } from '../../core/onedrive/fs/truncate.ts'
import { unlink } from '../../core/onedrive/fs/unlink.ts'
import { write } from '../../core/onedrive/fs/write.ts'
import type { DeltaHook } from '../../events/base.ts'
import type { ByteSource } from '../../io/types.ts'
import type { CapacityResult, DirListing, FileStat, PathSpec } from '../../types.ts'
import { VFSName } from '../../types.ts'
import { VFS } from '../base.ts'
import type { RedactedSchema } from '../secrets.ts'
import type { ConfigState, Handed } from '../types.ts'

export class OneDriveVFS extends VFS {
  override readonly name: string = VFSName.ONEDRIVE
  override readonly cachesReads: boolean = true
  // Graph driveItems carry an exact byte `size` for every file in both
  // listings and item gets; folders (including the root) report null with
  // the aggregate storage number in extra.
  override readonly sizesAlwaysKnown: boolean = true
  override readonly supportsSnapshot: boolean = true
  // stat and every read that can fill the cache stamp the item's cTag, the
  // read taking it before the bytes, so the gate compares like with like.
  override readonly readRevalidatable: boolean = true
  override readonly indexTtl: number = 86_400
  override readonly wholeWordSearch: boolean = true
  override readonly searchNeedsWalkLimit: boolean = true
  override readonly client: OneDriveClient
  private readonly config: OneDriveConfig

  constructor(config: OneDriveConfig) {
    super()
    this.config = config
    this.client = new OneDriveClient(config)
  }

  override readonly readsRanges: boolean = true

  override readdir(path: PathSpec, handed?: Handed): Promise<FileStat[] | DirListing> {
    return readdir(this.client, path, handed?.limit)
  }

  override read(
    path: PathSpec,
    _handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    if (offset === 0 && size === null) return readStream(this.client, path)
    return read(this.client, path, size === null ? { offset } : { offset, size })
  }

  override stat(path: PathSpec): Promise<FileStat> {
    return stat(this.client, path)
  }

  override exists(path: PathSpec): Promise<boolean> {
    return exists(this.client, path)
  }

  override readTree(path: PathSpec, handed?: Handed): Promise<Map<string, FileStat> | null> {
    return readTree(this.client, path, handed?.limit)
  }

  override write(path: PathSpec, data: ByteSource, signal?: AbortSignal): Promise<void> {
    return write(this.client, path, data, signal)
  }

  override create(path: PathSpec): Promise<void> {
    return create(this.client, path)
  }

  override mkdir(path: PathSpec, parents = false): Promise<void> {
    return mkdir(this.client, path, parents)
  }

  override unlink(path: PathSpec): Promise<void> {
    return unlink(this.client, path)
  }

  override rmdir(path: PathSpec): Promise<void> {
    return rmdir(this.client, path)
  }

  override rmR(path: PathSpec): Promise<void> {
    return rmR(this.client, path)
  }

  override rename(src: PathSpec, dst: PathSpec): Promise<void> {
    return rename(this.client, src, dst)
  }

  override copy(src: PathSpec, dst: PathSpec): Promise<void> {
    return copy(this.client, src, dst)
  }

  override dirCopy(src: PathSpec, dst: PathSpec): Promise<void> {
    return copy(this.client, src, dst)
  }

  override truncate(path: PathSpec, length: number, noCreate = false): Promise<void> {
    return truncate(this.client, path, length, noCreate)
  }

  override filesContaining(
    path: PathSpec,
    text: string,
    opts: { wholeWord: boolean; ignoreCase: boolean },
  ): Promise<PathSpec[] | null> {
    if (!opts.wholeWord || this.walkLimit < 0) return Promise.resolve(null)
    const config = this.client.config
    const scopes = [path].map((d) => [d, driveLoc(config, d.vfsPath)] as const)
    return filesContaining(config, scopes, text)
  }

  override capacity(): Promise<CapacityResult> {
    return onedriveCapacity(this.client)
  }

  override deltaHook(): DeltaHook {
    return buildDeltaHook(this.client)
  }

  override getState(): ConfigState<RedactedSchema<typeof OneDriveConfig>> {
    return this.configState(OneDriveConfig, this.config)
  }
}
