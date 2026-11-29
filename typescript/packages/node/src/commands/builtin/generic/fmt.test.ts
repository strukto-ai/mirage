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

describe.each(BACKENDS)('fmt (%s backend)', (kind) => {
  it('fmt -w fills to the width', async () => {
    const env = makeEnv(kind)
    try {
      expect(
        await env.run('fmt -w 20', ENC.encode('this is a long line that should be wrapped\n')),
      ).toEqual('this is a long\nline that should\nbe wrapped\n')
    } finally {
      await env.cleanup()
    }
  })

  it('fmt -w reads a file', async () => {
    const env = makeEnv(kind)
    try {
      env.createFile('f.txt', ENC.encode('short words in a line\n'))
      expect(await env.run('fmt -w 15 /data/f.txt')).toEqual('short words in\na line\n')
    } finally {
      await env.cleanup()
    }
  })
})
