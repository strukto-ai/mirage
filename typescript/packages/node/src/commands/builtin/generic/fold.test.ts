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

describe.each(BACKENDS)('fold (%s backend)', (kind) => {
  it('fold -w breaks at the width', async () => {
    const env = makeEnv(kind)
    try {
      expect(await env.run('fold -w 10', ENC.encode('abcdefghijklmnopqrstuvwxyz\n'))).toEqual(
        'abcdefghij\nklmnopqrst\nuvwxyz\n',
      )
    } finally {
      await env.cleanup()
    }
  })

  it('fold -w reads a file', async () => {
    const env = makeEnv(kind)
    try {
      env.createFile('f.txt', ENC.encode('abcdefghijklmnopqrstuvwxyz\n'))
      expect(await env.run('fold -w 10 /data/f.txt')).toEqual('abcdefghij\nklmnopqrst\nuvwxyz\n')
    } finally {
      await env.cleanup()
    }
  })

  it('fold -s breaks at blanks', async () => {
    const env = makeEnv(kind)
    try {
      expect(await env.run('fold -w 12 -s', ENC.encode('hello world this is a test\n'))).toEqual(
        'hello world \nthis is a \ntest\n',
      )
    } finally {
      await env.cleanup()
    }
  })
})
