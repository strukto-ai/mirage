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
  appendFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  rmdir,
  unlink,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { boundedMap } from '@struktoai/mirage-core/concurrency/limiter'
import { ObserverStoreBase } from '@struktoai/mirage-core/observe/store'

/**
 * ObserverStore backed by a directory of JSONL files. Created lazily on
 * first append. Mirrors the Python DiskObserverStore.
 */
export class DiskObserverStore extends ObserverStoreBase {
  private readonly root: string

  constructor(root: string) {
    super()
    // A trailing slash makes lstat follow a directory symlink.
    this.root = root && path.join(root, '.')
  }

  private abs(key: string): string {
    return path.join(this.root, key.replace(/^\/+/, ''))
  }

  async append(key: string, data: Uint8Array): Promise<void> {
    const absPath = this.abs(key)
    await mkdir(path.dirname(absPath), { recursive: true })
    await appendFile(absPath, data)
  }

  async write(key: string, data: Uint8Array): Promise<void> {
    const absPath = this.abs(key)
    await mkdir(path.dirname(absPath), { recursive: true })
    await writeFile(absPath, data)
  }

  async readMatching(suffix: string): Promise<Map<string, Uint8Array>> {
    const { files } = await this.walk(suffix)
    const entries = await boundedMap(
      files,
      async (key) => {
        const raw = await readFile(this.abs(key))
        return [key, new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)] as const
      },
      16,
    )
    return new Map(entries)
  }

  async clear(): Promise<void> {
    const { files, dirs } = await this.walk()
    for (const key of files) await unlink(this.abs(key))
    for (const directory of dirs.reverse()) await rmdir(directory)
  }

  /** Collect matching file keys, or all entries including links for clearing. */
  private async walk(suffix?: string): Promise<{ files: string[]; dirs: string[] }> {
    const files: string[] = []
    const dirs: string[] = []
    try {
      if (!(await lstat(this.root)).isDirectory()) return { files, dirs }
    } catch (err) {
      // Only an unwritten root means no history. A failed scan must propagate.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { files, dirs }
      throw err
    }
    const stack = ['']
    while (stack.length > 0) {
      const prefix = stack.pop()
      if (prefix === undefined) break
      const directory = this.abs(prefix)
      if (suffix === undefined) dirs.push(directory)
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const key = `${prefix}/${entry.name}`
        if (entry.isDirectory()) stack.push(key)
        else if (suffix === undefined || (key.endsWith(suffix) && entry.isFile())) files.push(key)
      }
    }
    return { files, dirs }
  }
}
