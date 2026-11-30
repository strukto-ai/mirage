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

describe.each(BACKENDS)('dirname (%s backend)', (kind) => {
  it('dirname strips the last component', async () => {
    const env = makeEnv(kind)
    try {
      expect(await env.run('dirname /foo/bar/baz.txt')).toEqual('/foo/bar\n')
    } finally {
      await env.cleanup()
    }
  })

  it('dirname of a top-level name is the root', async () => {
    const env = makeEnv(kind)
    try {
      expect(await env.run('dirname /foo')).toEqual('/\n')
    } finally {
      await env.cleanup()
    }
  })
})
