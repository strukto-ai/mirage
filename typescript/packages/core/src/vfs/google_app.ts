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

import type { GoogleApiAccessor } from '../accessor/google_api.ts'
import { TokenManager } from '../core/google/client.ts'
import { GoogleConfig } from '../core/google/config.ts'
import { appDeltaHook } from '../core/google/events.ts'
import { filesContaining } from '../core/google/search.ts'
import type { DeltaHook } from '../events/base.ts'
import type { DirListing, FileStat, PathSpec } from '../types.ts'
import { BaseVFS } from './base.ts'
import type { RedactedSchema } from './secrets.ts'
import type { ConfigState, Handed } from './types.ts'

export interface GoogleApp<A extends GoogleApiAccessor> {
  mime: string
  vocabulary: ReadonlySet<string>
  makeFilename: (title: string, id: string, modified?: string) => string
  readdir: (accessor: A, path: PathSpec) => Promise<FileStat[] | DirListing>
  stat: (accessor: A, path: PathSpec) => Promise<FileStat>
  unlink: (accessor: A, path: PathSpec, entry?: FileStat | null) => Promise<void>
  rename: (accessor: A, src: PathSpec, dst: PathSpec, entry: FileStat | null) => Promise<void>
}

/** The owned/shared Drive tree behind a Docs, Sheets or Slides mount. */
export abstract class GoogleAppVFS<A extends GoogleApiAccessor> extends BaseVFS {
  override readonly cachesReads: boolean = true
  override readonly indexTtl: number = 86_400
  override readonly readRevalidatable: boolean = true
  override readonly wholeWordSearch: boolean = true
  override readonly searchNeedsWalkLimit: boolean = true
  override readonly handed = { unlink: ['entry'], rename: ['entry'] } as const
  override readonly accessor: A

  protected constructor(
    readonly config: GoogleConfig,
    Accessor: new (options: { tokenManager: TokenManager }) => A,
    private readonly app: GoogleApp<A>,
  ) {
    super()
    this.accessor = new Accessor({ tokenManager: new TokenManager(config) })
  }

  override readdir(path: PathSpec): Promise<FileStat[] | DirListing> {
    return this.app.readdir(this.accessor, path)
  }

  override stat(path: PathSpec): Promise<FileStat> {
    return this.app.stat(this.accessor, path)
  }

  override unlink(path: PathSpec, handed?: Handed): Promise<void> {
    return this.app.unlink(this.accessor, path, handed?.entry)
  }

  override rename(src: PathSpec, dst: PathSpec, handed?: Handed): Promise<void> {
    return this.app.rename(this.accessor, src, dst, handed?.entry ?? null)
  }

  override filesContaining(
    path: PathSpec,
    text: string,
    opts: { wholeWord: boolean; ignoreCase: boolean },
  ): Promise<PathSpec[] | null> {
    if (!opts.wholeWord || this.walkLimit < 0) return Promise.resolve(null)
    const app = this.app
    return filesContaining(this.accessor, app.readdir, app.mime, app.vocabulary, text, [path])
  }

  override deltaHook(): DeltaHook {
    return appDeltaHook(this.accessor, this.app.mime, this.app.makeFilename)
  }

  override getState(): Promise<ConfigState<RedactedSchema<typeof GoogleConfig>>> {
    return Promise.resolve(this.configState(GoogleConfig, this.config))
  }
}
