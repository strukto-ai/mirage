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

import { FileStat, FileType, type PathSpec } from '../../src/types.ts'

const ENC = new TextEncoder()

export const bytesOf = (body: Uint8Array | null | undefined): Uint8Array => body ?? new Uint8Array()

// A fake mount whose files the test grows between polls.
export class Growing {
  // A null entry is a directory.
  constructor(
    readonly data: Map<string, Uint8Array | null>,
    readonly sized = true,
  ) {}
  wholeReads = 0
  ranged = 0
  windows: (number | null)[] = []
  stat = (p: PathSpec): Promise<FileStat> => {
    const data = this.data.get(p.virtual)
    if (data === undefined) {
      const err = new Error('ENOENT') as Error & { code: string }
      err.code = 'ENOENT'
      return Promise.reject(err)
    }
    if (data === null) {
      return Promise.resolve(
        new FileStat({ name: p.virtual.split('/').pop() ?? '', type: FileType.DIRECTORY }),
      )
    }
    return Promise.resolve(
      new FileStat({
        name: p.virtual.split('/').pop() ?? '',
        size: this.sized ? data.byteLength : null,
        type: FileType.FILE,
      }),
    )
  }
  stream = async function* (this: Growing, p: PathSpec): AsyncIterable<Uint8Array> {
    await Promise.resolve()
    this.wholeReads++
    yield bytesOf(this.data.get(p.virtual))
  }.bind(this)
  readRange = async function* (
    this: Growing,
    p: PathSpec,
    offset: number,
    size: number | null,
  ): AsyncIterable<Uint8Array> {
    await Promise.resolve()
    this.windows.push(size)
    const window = bytesOf(this.data.get(p.virtual)).slice(
      offset,
      size === null ? undefined : offset + size,
    )
    this.ranged += window.byteLength
    yield window
  }.bind(this)
  set(path: string, text: string): void {
    this.data.set(path, ENC.encode(text))
  }
  append(path: string, text: string): void {
    const prior = this.data.get(path) ?? new Uint8Array()
    const added = ENC.encode(text)
    const out = new Uint8Array(prior.byteLength + added.byteLength)
    out.set(prior, 0)
    out.set(added, prior.byteLength)
    this.data.set(path, out)
  }
}
