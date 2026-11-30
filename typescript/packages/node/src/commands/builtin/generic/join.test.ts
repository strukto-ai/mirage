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

describe.each(BACKENDS)('join (%s backend)', (kind) => {
  it('join -o selects output fields', async () => {
    const env = makeEnv(kind)
    try {
      env.createFile('a.txt', ENC.encode('1 a c\n2 b d\n'))
      env.createFile('b.txt', ENC.encode('1 x z\n2 y w\n'))
      // -o FILE.FIELD is 1-based over all fields (key included): 0=key,
      // 1.2=file1 field 2, 2.2=file2 field 2.
      const result = await env.run('join -o 0,1.2,2.2 /data/a.txt /data/b.txt')
      expect(result).toContain('1 a x')
      expect(result).toContain('2 b y')
    } finally {
      await env.cleanup()
    }
  })
})
