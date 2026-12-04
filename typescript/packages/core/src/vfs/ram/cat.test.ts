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

import { runRamCommand } from '../../../tests/fixtures/ram_command.ts'
import { describe, expect, it } from 'vitest'
import { RAMVFS } from './ram.ts'
import { PathSpec } from '../../types.ts'

describe('cat', () => {
  it('full byte range (256 bytes)', async () => {
    const vfs = new RAMVFS()
    const data = new Uint8Array(256)
    for (let i = 0; i < 256; i++) data[i] = i
    vfs.store.files.set('/tmp/f.bin', data)
    const io = await runRamCommand('cat', vfs, { paths: [PathSpec.fromStrPath('/tmp/f.bin')] })
    const buf = await io.materializeStdout()
    expect(buf.byteLength).toBe(256)
    for (let i = 0; i < 256; i++) expect(buf[i]).toBe(i)
  })
})
