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

import { describe, expect, it } from 'vitest'
import { IOResult, materialize, type ByteSource } from '../../../../../io/types.ts'
import { ContentType, FileStat, FileType, PathSpec } from '../../../../../types.ts'
import { enoent, exdev } from '../../../../../errors/fs.ts'
import { mountKey } from '../../../../../utils/key_prefix.ts'
import { rstripSlash } from '../../../../../utils/slash.ts'
import type { DispatchFn } from '../../../../../runtime/types.ts'
import { runCp } from './cp.ts'

function spec(path: string): PathSpec {
  return new PathSpec({
    virtual: path,
    directory: path,
    resolved: false,
    vfsPath: mountKey(path, ''),
  })
}

function makeDispatch(files: Map<string, Uint8Array>, dirs: Set<string>): DispatchFn {
  return async (op: string, path: PathSpec, args?: readonly unknown[]) => {
    const k = rstripSlash(path.virtual)
    const name = k.split('/').pop() ?? ''
    if (op === 'copy') return Promise.reject(exdev(path))
    if (op === 'stat') {
      if (dirs.has(k)) {
        return Promise.resolve([new FileStat({ name, type: FileType.DIRECTORY }), new IOResult()])
      }
      if (files.has(k)) {
        return Promise.resolve([
          new FileStat({ name, type: FileType.FILE, content: ContentType.TEXT }),
          new IOResult(),
        ])
      }
      return Promise.reject(enoent(k))
    }
    if (op === 'read') return Promise.resolve([files.get(k) ?? null, new IOResult()])
    if (op === 'readdir') {
      const base = k + '/'
      return Promise.resolve([
        [...files.keys()].filter((f) => f.startsWith(base)).sort(),
        new IOResult(),
      ])
    }
    if (op === 'write') {
      files.set(k, await materialize(args?.[0] as ByteSource))
      return Promise.resolve([null, new IOResult()])
    }
    if (op === 'mkdir') {
      dirs.add(k)
      return Promise.resolve([null, new IOResult()])
    }
    return Promise.resolve([null, new IOResult()])
  }
}

describe('crossmount cp relay', () => {
  it('copies one file across mounts', async () => {
    const files = new Map([['/src/a.txt', new Uint8Array([1, 2, 3])]])
    // Both mount roots exist, like every real mount: cp probes the
    // destination's parent before creating anything under it.
    const dispatch = makeDispatch(files, new Set(['/src', '/dst']))
    const [, io] = await runCp([spec('/src/a.txt'), spec('/dst/a.txt')], {}, dispatch)
    expect(files.get('/dst/a.txt')).toEqual(new Uint8Array([1, 2, 3]))
    expect(io.exitCode).toBe(0)
  })

  it('copies every file of a recursive copy', async () => {
    const files = new Map([
      ['/src/x.txt', new Uint8Array([1])],
      ['/src/sub/y.txt', new Uint8Array([2])],
    ])
    const dispatch = makeDispatch(files, new Set(['/src', '/src/sub']))
    const [, io] = await runCp([spec('/src'), spec('/dst')], { recursive: true }, dispatch)
    expect(files.has('/dst/x.txt')).toBe(true)
    expect(files.has('/dst/sub/y.txt')).toBe(true)
    expect(io.exitCode).toBe(0)
  })
})
