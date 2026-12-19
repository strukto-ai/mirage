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

import { isMissingPath } from '../../../errors/fs.ts'
import { getLogger } from '../../../utils/log.ts'
import type { VFSEntry, VFSStat } from '../../types.ts'
import type { SyncVFS } from './types.ts'

const logger = getLogger('mirage.runtime.python.pyodide.list')

/**
 * The names Emscripten's getdents reads for a directory, its own two first.
 *
 * Args:
 *   children: the names the directory's node holds.
 */
export function dirNames(children: readonly string[]): string[] {
  return ['.', '..', ...children]
}

/**
 * A name a repeat listing found, classified by its own stat as the first
 * listing's file adapter classifies it, or left as the listing's row when
 * that stat fails, the way the file adapter degrades one.
 *
 * Args:
 *   sync: the worker's blocking way to the mounts.
 *   path: the name's path.
 *   entry: the listing's row for it.
 */
export function ownRow(sync: SyncVFS, path: string, entry: VFSEntry): VFSEntry | VFSStat {
  if (entry.isDir) return entry
  try {
    return sync.stat(path)
  } catch (error) {
    if (!isMissingPath(error)) logger.warn?.(`mirage: cannot stat ${path}: ${String(error)}`)
    return entry
  }
}
