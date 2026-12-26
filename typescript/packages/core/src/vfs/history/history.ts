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

import { HistoryClient } from '../../core/history/client.ts'
import { read as historyRead } from '../../core/history/fs/read.ts'
import { readdir as historyReaddir } from '../../core/history/fs/readdir.ts'
import { stat as historyStat } from '../../core/history/fs/stat.ts'
import type { Observer } from '../../observe/observer.ts'
import type { FileStat, PathSpec } from '../../types.ts'
import { VFSName } from '../../types.ts'
import { Made } from '../../utils/dates.ts'
import { VFS } from '../base.ts'
import { type VFSStateBase } from '../types.ts'

export const HISTORY_PREFIX = '/.bash_history'

/**
 * Read-only view VFS backing the /.bash_history mount. Renders GNU
 * views from the workspace's hidden recorder on every read; holds no
 * storage of its own.
 */
export class HistoryViewVFS extends VFS {
  override readonly name = VFSName.HISTORY
  override readonly cachesReads = false
  // The view renders from in-memory events, so stat() sizes it by
  // rendering: cheap, no network, and never null.
  override readonly sizesAlwaysKnown = true
  override readonly client: HistoryClient

  constructor(observer: Observer, session: string | null = null, made: Made = new Made()) {
    super()
    this.client = new HistoryClient(observer, made, session)
  }

  /** The view one session reads: its own commands, whatever else is bound. */
  forSession(session: string): HistoryViewVFS {
    return new HistoryViewVFS(this.client.observer, session, this.client.made)
  }

  override readdir(path: PathSpec): Promise<FileStat[]> {
    return historyReaddir(this.client, path)
  }

  override async read(path: PathSpec): Promise<Uint8Array> {
    return historyRead(this.client, path)
  }

  override stat(path: PathSpec): Promise<FileStat> {
    return historyStat(this.client, path)
  }

  /** The view owns nothing, so its type alone rebuilds it. */
  override getState(): VFSStateBase {
    return { type: this.name }
  }
}
