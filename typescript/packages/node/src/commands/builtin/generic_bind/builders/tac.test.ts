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
import { BACKENDS, makeEnv } from '../../../../../tests/fixtures/backend_env.ts'

const ENC = new TextEncoder()

describe.each(BACKENDS)('tac (%s backend)', (kind) => {
  it('tac reverses stdin lines', async () => {
    const env = makeEnv(kind)
    try {
      expect(await env.run('tac', ENC.encode('a\nb\nc\n'))).toEqual('c\nb\na\n')
    } finally {
      await env.cleanup()
    }
  })

  it('tac reverses file lines', async () => {
    const env = makeEnv(kind)
    try {
      env.createFile('f.txt', ENC.encode('1\n2\n3\n'))
      expect(await env.run('tac /data/f.txt')).toEqual('3\n2\n1\n')
    } finally {
      await env.cleanup()
    }
  })
})
