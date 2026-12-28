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

import { GDriveClient } from '../../core/gdrive/client.ts'
import { capacity as gdriveCapacity } from '../../core/gdrive/fs/capacity.ts'
import { checksum as gdriveChecksum } from '../../core/gdrive/fs/checksum.ts'
import { copy as gdriveCopy } from '../../core/gdrive/fs/copy.ts'
import { create as gdriveCreate } from '../../core/gdrive/fs/create.ts'
import { buildDeltaHook } from '../../core/gdrive/events.ts'
import { exists as gdriveExists } from '../../core/gdrive/fs/exists.ts'
import { mkdir as gdriveMkdir } from '../../core/gdrive/fs/mkdir.ts'
import { read as gdriveRead, readStream as gdriveStream } from '../../core/gdrive/fs/read.ts'
import {
  readdir as gdriveReaddir,
  readTree as gdriveReadTree,
} from '../../core/gdrive/fs/readdir.ts'
import { rename as gdriveRename } from '../../core/gdrive/fs/rename.ts'
import { rmR as gdriveRmR } from '../../core/gdrive/fs/rm.ts'
import { rmdir as gdriveRmdir } from '../../core/gdrive/fs/rmdir.ts'
import { filesContaining as gdriveFilesContaining } from '../../core/gdrive/search.ts'
import { setAttrs as gdriveSetAttrs } from '../../core/gdrive/fs/set_attrs.ts'
import { stat as gdriveStat } from '../../core/gdrive/fs/stat.ts'
import { truncate as gdriveTruncate } from '../../core/gdrive/fs/truncate.ts'
import { unlink as gdriveUnlink } from '../../core/gdrive/fs/unlink.ts'
import { write as gdriveWrite } from '../../core/gdrive/fs/write.ts'
import { TokenManager } from '../../core/google/client.ts'
import { type DeltaHook } from '../../events/index.ts'
import type { ByteSource } from '../../io/types.ts'
import type { CapacityResult, DirListing, FileStat, PathSpec, SetAttrFields } from '../../types.ts'
import { VFSName } from '../../types.ts'
import { VFS } from '../base.ts'
import type { RedactedSchema } from '../secrets.ts'
import type { ConfigState, Handed } from '../types.ts'
import { GoogleDriveConfig } from './config.ts'

export const VFS_MD = `\`\`\`text
{prefix}
  <folder>/              # the Drive folder hierarchy, mirrored
    <name>.gdoc.json     # Google Docs: documents.get JSON
    <name>.gsheet.json   # Google Sheets: spreadsheets.get JSON
    <name>.gslide.json   # Google Slides: presentations.get JSON
    <file>               # PDFs, images and the rest: raw bytes
  <shared-drive>/        # each shared drive you can see
\`\`\`

- The full Drive view, folders mirrored, with files shared into My Drive.
- A \`/\` in a Drive name shows as \`∕\` (U+2215), and a \`∕\` in a name you write
  is stored as \`/\`.
- All text of a \`.gdoc.json\` or \`.gslide.json\`:
  \`[.. | .textRun? // empty | .content] | add\`. A doc's tabs are under
  \`.tabs[].documentTab\`, nested through \`.childTabs\`.
- A \`.gsheet.json\`'s tab names: \`.sheets[].properties.title\`; its first
  tab's cells: \`.sheets[0].data[0].rowData[]?.values[]?.formattedValue\`.`

export const GWS_VFS_MD = `- Changes by id (create, export, permissions) go through the
  \`{cli} drive\` CLI.`

export class GoogleDriveVFS extends VFS {
  override readonly name: string = VFSName.GDRIVE
  override readonly cachesReads: boolean = true
  override readonly statXattrs = new Map([['user.gdrive.id', 'file_id']])
  override readonly supportsSnapshot: boolean = true
  override readonly readRevalidatable: boolean = true
  override readonly indexTtl: number = 86_400
  override readonly handed = {
    readdir: ['entry'],
    read: ['entry'],
    stat: ['entry'],
    checksum: ['entry'],
    exists: ['entry'],
    readTree: ['entry'],
    write: ['entry', 'parent'],
    create: ['entry', 'parent'],
    mkdir: ['parent'],
    unlink: ['entry'],
    rmdir: ['entry'],
    rmR: ['entry'],
    rename: ['entry', 'parent', 'dstParent', 'dstEntry'],
    copy: ['entry', 'dstParent', 'dstEntry'],
    dirCopy: ['entry', 'dstParent', 'dstEntry'],
    truncate: ['entry', 'parent'],
    setattr: ['entry'],
    filesContaining: ['entry'],
  } as const
  override vfsMd: string = VFS_MD
  override cliMd: Readonly<Record<string, string>> = { gws: GWS_VFS_MD }
  override readonly wholeWordSearch: boolean = true
  override readonly searchNeedsWalkLimit: boolean = true
  readonly config: GoogleDriveConfig
  override readonly client: GDriveClient

  constructor(config: GoogleDriveConfig) {
    super()
    this.config = config
    const tm = new TokenManager(config)
    this.client = new GDriveClient({ tokenManager: tm })
  }

  override readonly readsRanges: boolean = true

  override readdir(path: PathSpec, handed?: Handed): Promise<FileStat[] | DirListing> {
    return gdriveReaddir(this.client, path, handed?.entry)
  }

  override read(
    path: PathSpec,
    handed?: Handed,
    offset = 0,
    size: number | null = null,
  ): Promise<ByteSource> | AsyncIterable<Uint8Array> {
    if (offset === 0 && size === null) {
      return gdriveStream(this.client, path, handed?.entry)
    }
    return gdriveRead(
      this.client,
      path,
      size === null ? { offset } : { offset, size },
      handed?.entry,
    )
  }

  override stat(path: PathSpec, handed?: Handed): Promise<FileStat> {
    return gdriveStat(this.client, path, handed?.entry)
  }

  override checksum(path: PathSpec, algorithm: string, handed?: Handed): Promise<string | null> {
    return gdriveChecksum(this.client, path, algorithm, handed?.entry)
  }

  override exists(path: PathSpec, handed?: Handed): Promise<boolean> {
    return gdriveExists(this.client, path, handed?.entry)
  }

  override readTree(path: PathSpec, handed?: Handed): Promise<Map<string, FileStat> | null> {
    return gdriveReadTree(this.client, path, handed?.entry, handed?.limit)
  }

  override write(
    path: PathSpec,
    data: ByteSource,
    signal?: AbortSignal,
    handed: Handed = {},
  ): Promise<FileStat | null> {
    return gdriveWrite(this.client, path, data, handed, signal)
  }

  override create(path: PathSpec, handed: Handed = {}): Promise<FileStat | null> {
    return gdriveCreate(this.client, path, handed)
  }

  override mkdir(path: PathSpec, parents = false, handed: Handed = {}): Promise<FileStat | null> {
    return gdriveMkdir(this.client, path, parents, handed)
  }

  override unlink(path: PathSpec, handed?: Handed): Promise<void> {
    return gdriveUnlink(this.client, path, handed)
  }

  override rmdir(path: PathSpec, handed?: Handed): Promise<void> {
    return gdriveRmdir(this.client, path, handed)
  }

  override rmR(path: PathSpec, handed: Handed = {}): Promise<void> {
    return gdriveRmR(this.client, path, handed)
  }

  override rename(src: PathSpec, dst: PathSpec, handed: Handed = {}): Promise<FileStat | null> {
    return gdriveRename(this.client, src, dst, handed)
  }

  override copy(
    src: PathSpec,
    dst: PathSpec,
    signal?: AbortSignal,
    handed: Handed = {},
  ): Promise<FileStat | null> {
    return gdriveCopy(this.client, src, dst, signal, handed)
  }

  override dirCopy(src: PathSpec, dst: PathSpec, handed: Handed = {}): Promise<FileStat | null> {
    return gdriveCopy(this.client, src, dst, undefined, handed)
  }

  override truncate(
    path: PathSpec,
    length: number,
    noCreate = false,
    handed: Handed = {},
  ): Promise<void> {
    return gdriveTruncate(this.client, path, length, noCreate, handed)
  }

  override filesContaining(
    path: PathSpec,
    text: string,
    opts: { wholeWord: boolean; ignoreCase: boolean },
    handed?: Handed,
  ): Promise<PathSpec[] | null> {
    if (!opts.wholeWord || this.walkLimit < 0) return Promise.resolve(null)
    return gdriveFilesContaining(this.client, text, path, handed?.entry)
  }

  override setattr(
    path: PathSpec,
    fields: SetAttrFields,
    handed?: Handed,
  ): Promise<Record<string, number | string>> {
    return gdriveSetAttrs(this.client, path, fields, handed?.entry ?? null)
  }

  override capacity(): Promise<CapacityResult> {
    return gdriveCapacity(this.client)
  }

  override deltaHook(): DeltaHook {
    return buildDeltaHook(this.client)
  }

  override getState(): Promise<ConfigState<RedactedSchema<typeof GoogleDriveConfig>>> {
    return Promise.resolve(this.configState(GoogleDriveConfig, this.config))
  }
}
