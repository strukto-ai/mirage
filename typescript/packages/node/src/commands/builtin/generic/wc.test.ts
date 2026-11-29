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
import { BACKENDS, makeEnv } from '../../../../tests/fixtures/backend_env.ts'

const ENC = new TextEncoder()

describe.each(BACKENDS)('wc (%s backend)', (kind) => {
  it('wc -L reports the longest line', async () => {
    const env = makeEnv(kind)
    try {
      env.createFile('f.txt', ENC.encode('short\na much longer line\nmed\n'))
      expect((await env.run('wc -L /data/f.txt')).trim().split(/\s+/)[0]).toEqual('18')
    } finally {
      await env.cleanup()
    }
  })

  it('wc -L of an empty file is 0', async () => {
    const env = makeEnv(kind)
    try {
      env.createFile('f.txt', new Uint8Array())
      expect(await env.run('wc -L /data/f.txt')).toBe('0 /data/f.txt\n')
    } finally {
      await env.cleanup()
    }
  })
})
