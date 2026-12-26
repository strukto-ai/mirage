import { SharePointClient, SharePointConfig } from '../../core/sharepoint/client.ts'
import { copy } from '../../core/sharepoint/fs/copy.ts'
import { create } from '../../core/sharepoint/fs/create.ts'
import { buildDeltaHook } from '../../core/sharepoint/events.ts'
import { exists } from '../../core/sharepoint/fs/exists.ts'
import { mkdir } from '../../core/sharepoint/fs/mkdir.ts'
import { read } from '../../core/sharepoint/fs/read.ts'
import { readdir, readTree } from '../../core/sharepoint/fs/readdir.ts'
import { rename } from '../../core/sharepoint/fs/rename.ts'
import { rmR } from '../../core/sharepoint/fs/rm.ts'
import { rmdir } from '../../core/sharepoint/fs/rmdir.ts'
import { filesContaining } from '../../core/sharepoint/search.ts'
import { stat } from '../../core/sharepoint/fs/stat.ts'
import { readStream } from '../../core/sharepoint/fs/stream.ts'
import { truncate } from '../../core/sharepoint/fs/truncate.ts'
import { unlink } from '../../core/sharepoint/fs/unlink.ts'
import { write } from '../../core/sharepoint/fs/write.ts'
import type { DeltaHook } from '../../events/base.ts'
import type { ByteSource } from '../../io/types.ts'
import type { DirListing, FileStat, PathSpec } from '../../types.ts'
import { VFSName } from '../../types.ts'
import { VFS } from '../base.ts'
import type { RedactedSchema } from '../secrets.ts'
import type { ConfigState, Handed } from '../types.ts'

export const VFS_MD = `\`\`\`text
{prefix}
  <site>/             # every SharePoint site the account reaches
    <library>/        # its document libraries (drives)
      <path>          # the drive's files and folders
\`\`\`

- An unscoped mount reads \`/{site_name}/{library_name}/{path_to_file}\`.`

export class SharePointVFS extends VFS {
  override readonly name: string = VFSName.SHAREPOINT
  override readonly cachesReads: boolean = true
  // Graph drive items carry an exact content-length size and the site
  // and drive levels are plain directories; unlike onedrive there is
  // no aggregate-size root item.
  override readonly sizesAlwaysKnown: boolean = true
  override readonly supportsSnapshot: boolean = true
  // stat and every read that can fill the cache stamp the item's cTag, the
  // read taking it before the bytes, so the gate compares like with like.
  override readonly readRevalidatable: boolean = true
  override readonly indexTtl: number = 86_400
  override vfsMd: string = VFS_MD
  override readonly wholeWordSearch: boolean = true
  override readonly searchNeedsWalkLimit: boolean = true
  override readonly client: SharePointClient
  private readonly config: SharePointConfig

  constructor(config: SharePointConfig) {
    super()
    this.config = config
    this.client = new SharePointClient(config)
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
    return filesContaining(this.client, text, [path])
  }

  override deltaHook(): DeltaHook {
    return buildDeltaHook(this.client)
  }

  override getState(): ConfigState<RedactedSchema<typeof SharePointConfig>> {
    return this.configState(SharePointConfig, this.config)
  }
}
