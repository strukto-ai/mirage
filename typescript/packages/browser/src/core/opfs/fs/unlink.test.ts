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
import { makeMockClient, spec } from '../../../../tests/test-utils.ts'
import { exists } from './exists.ts'
import { mkdir } from './mkdir.ts'
import { unlink } from './unlink.ts'
import { write } from './write.ts'

describe('opfs/unlink', () => {
  it('removes an existing file', async () => {
    const client = makeMockClient()
    await write(client, spec('/x'), new Uint8Array([1]))
    await unlink(client, spec('/x'))
    expect(await exists(client, spec('/x'))).toBe(false)
  })
  it('is a no-op on missing', async () => {
    const client = makeMockClient()
    await expect(unlink(client, spec('/missing'))).resolves.toBeUndefined()
  })
  it('answers EISDIR for a directory and keeps it, as unlink(2)', async () => {
    const client = makeMockClient()
    await mkdir(client, spec('/d'))
    await expect(unlink(client, spec('/d'))).rejects.toMatchObject({ code: 'EISDIR' })
    expect(await exists(client, spec('/d'))).toBe(true)
  })
  it('answers ENOTDIR for a name under a plain file', async () => {
    const client = makeMockClient()
    await write(client, spec('/f'), new Uint8Array([1]))
    await expect(unlink(client, spec('/f/x'))).rejects.toMatchObject({ code: 'ENOTDIR' })
    expect(await exists(client, spec('/f'))).toBe(true)
  })
})
