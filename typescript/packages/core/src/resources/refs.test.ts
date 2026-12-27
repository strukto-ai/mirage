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
import { secretRefs } from './refs.ts'

describe('secretRefs', () => {
  it('counts a keyed pointer and a managed env entry as a saved entry', () => {
    const config = {
      mounts: {
        '/bases': {
          vfs: 'airtable',
          config: { token: { from: 'strukto', ref: 'bases', key: 'token' } },
        },
      },
      machines: { box: { provider: 'host', env: { from: 'strukto', ref: 'x' } } },
      env: {
        TOKEN: { from: 'strukto', ref: 'ci', readonly: true },
        PLAIN: { value: 'v', readonly: true },
      },
    }
    expect(secretRefs(config)).toEqual(['bases', 'ci'])
  })
})
