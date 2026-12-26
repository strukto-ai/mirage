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
import { BackendClient } from '../api/base.ts'
import { perClient } from './bind.ts'

class FakeClient extends BackendClient {}

describe('perClient', () => {
  it('builds once per client', () => {
    const built: FakeClient[] = []
    const cached = perClient((client: FakeClient) => {
      built.push(client)
      return [`routes-${String(built.length)}`]
    })
    const client = new FakeClient()
    const first = cached(client)
    expect(cached(client)).toBe(first)
    expect(built).toEqual([client])
  })

  it('distinct clients get distinct builds', () => {
    const cached = perClient((_client: FakeClient) => ({}))
    expect(cached(new FakeClient())).not.toBe(cached(new FakeClient()))
  })
})
