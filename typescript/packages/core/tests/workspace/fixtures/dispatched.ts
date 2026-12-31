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

import { materialize, type ByteSource } from '../../../src/io/types.ts'
import { RAMVFS } from '../../../src/vfs/ram/ram.ts'
import { VFS } from '../../../src/vfs/base.ts'
import type { Handed } from '../../../src/vfs/types.ts'
import { enoent } from '../../../src/errors/fs.ts'
import type { PathSpec } from '../../../src/types.ts'
import { FileStat, FileType } from '../../../src/types.ts'

const ENC = new TextEncoder()

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms))

/** A cached store whose stream hands out 10-byte chunks, counting each one
 * the backend delivered. Mirrors Python's Tape. */
export class Tape extends VFS {
  override readonly name: string = 'tape'
  override readonly cachesReads: boolean = true
  readonly files = new Map<string, Uint8Array>([['a.txt', ENC.encode('0123456789'.repeat(5))]])
  failAt: number | null = null
  delay = 0
  pulled = 0
  reads = 0
  closed = false

  override readdir(): Promise<FileStat[]> {
    return Promise.resolve(
      [...this.files.entries()].map(
        ([name, data]) => new FileStat({ name, type: FileType.FILE, size: data.byteLength }),
      ),
    )
  }

  override stat(path: PathSpec): Promise<FileStat> {
    const key = path.vfsPath.replace(/^\/+/, '')
    if (key === '') return Promise.resolve(new FileStat({ name: '/', type: FileType.DIRECTORY }))
    const data = this.files.get(key)
    if (data === undefined) return Promise.reject(enoent(path))
    return Promise.resolve(new FileStat({ name: key, type: FileType.FILE, size: data.byteLength }))
  }

  override read(path: PathSpec): Promise<ByteSource> {
    this.reads += 1
    const data = this.files.get(path.vfsPath.replace(/^\/+/, ''))
    if (data === undefined) return Promise.reject(enoent(path))
    return Promise.resolve(this.chunksOf(data))
  }

  override async write(path: PathSpec, data: ByteSource): Promise<void> {
    this.files.set(path.vfsPath.replace(/^\/+/, ''), await materialize(data))
  }

  private async *chunksOf(data: Uint8Array): AsyncIterable<Uint8Array> {
    try {
      for (let at = 0; at < data.byteLength; at += 10) {
        await sleep(this.delay)
        if (at === this.failAt) throw new Error('tape snapped')
        this.pulled += 1
        yield data.subarray(at, at + 10)
      }
    } finally {
      this.closed = true
    }
  }
}

export const TAPE = '/tape/a.txt'

// A caching RAM mount that answers the read stand-ins itself.
export class StandInRAM extends RAMVFS {
  override readonly cachesReads = true
  readonly asked: string[] = []

  override firstLines(_path: PathSpec, _n: number, _handed?: Handed): Promise<Uint8Array> {
    this.asked.push('first_lines')
    return Promise.resolve(ENC.encode('stand-in\n'))
  }

  override lineCount(_path: PathSpec, _handed?: Handed): Promise<number> {
    this.asked.push('line_count')
    return Promise.resolve(7)
  }
}

export class StalledWriteRAM extends RAMVFS {
  armed = false
  calls = 0
  release = (): void => undefined

  override async write(path: PathSpec, data: ByteSource): Promise<void> {
    if (this.armed) {
      this.calls += 1
      await new Promise<void>((resolve) => {
        this.release = resolve
      })
    }
    return super.write(path, data)
  }
}
