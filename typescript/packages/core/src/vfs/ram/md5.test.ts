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

import { runTextCommand } from '../../../tests/fixtures/ram_command.ts'
import { describe, expect, it } from 'vitest'
import { RAMVFS } from './ram.ts'
import { PathSpec } from '../../types.ts'
import { md5Hex } from '../../utils/hash.ts'

const ENC = new TextEncoder()

function runMd5(
  vfs: RAMVFS,
  paths: PathSpec[],
  stdin: Uint8Array | null = null,
): Promise<{ out: string; exitCode: number }> {
  return runTextCommand('md5', vfs, { paths, stdin })
}

describe('md5', () => {
  it('matches md5Hex for a single file', async () => {
    const vfs = new RAMVFS()
    const data = ENC.encode('hello')
    vfs.store.files.set('/tmp/f.txt', data)
    vfs.store.dirs.add('/tmp')
    const expected = md5Hex(data)
    const r = await runMd5(vfs, [PathSpec.fromStrPath('/tmp/f.txt')])
    expect(r.exitCode).toBe(0)
    expect(r.out).toBe(`${expected}  /tmp/f.txt\n`)
  })

  it('handles empty file', async () => {
    const vfs = new RAMVFS()
    const data = new Uint8Array()
    vfs.store.files.set('/tmp/empty.txt', data)
    vfs.store.dirs.add('/tmp')
    const expected = md5Hex(data)
    const r = await runMd5(vfs, [PathSpec.fromStrPath('/tmp/empty.txt')])
    expect(r.exitCode).toBe(0)
    expect(r.out).toBe(`${expected}  /tmp/empty.txt\n`)
  })

  it('hashes stdin when no paths', async () => {
    const vfs = new RAMVFS()
    const data = ENC.encode('disk content')
    const expected = `${md5Hex(data)}  -\n`
    const r = await runMd5(vfs, [], data)
    expect(r.exitCode).toBe(0)
    expect(r.out).toBe(expected)
  })

  it('hashes multiple files', async () => {
    const vfs = new RAMVFS()
    const d1 = ENC.encode('one')
    const d2 = ENC.encode('two')
    vfs.store.files.set('/a.txt', d1)
    vfs.store.files.set('/b.txt', d2)
    const r = await runMd5(vfs, [PathSpec.fromStrPath('/a.txt'), PathSpec.fromStrPath('/b.txt')])
    expect(r.exitCode).toBe(0)
    expect(r.out).toBe(`${md5Hex(d1)}  /a.txt\n${md5Hex(d2)}  /b.txt\n`)
  })
})
