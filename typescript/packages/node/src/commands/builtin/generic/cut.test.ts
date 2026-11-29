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
import { makeEnv, BACKENDS } from '../../../../tests/fixtures/backend_env.ts'

const ENC = new TextEncoder()

describe.each(BACKENDS)('cut (%s backend)', (kind) => {
  it('cut --complement removes selected field', async () => {
    const env = makeEnv(kind)
    try {
      const data = ENC.encode('a:b:c:d\n')
      const result = await env.run('cut -d: -f2 --complement', data)
      expect(result).toBe('a:c:d\n')
    } finally {
      await env.cleanup()
    }
  })

  it('cut -z null delimiter', async () => {
    const env = makeEnv(kind)
    try {
      const data = new Uint8Array([0x61, 0x3a, 0x62, 0x00, 0x63, 0x3a, 0x64, 0x00])
      const result = await env.run('cut -d: -f1 -z', data)
      expect(result).toBe('a\x00c\x00')
    } finally {
      await env.cleanup()
    }
  })
})
