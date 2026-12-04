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
import { formPairs } from './form.ts'

describe('formPairs', () => {
  it('brackets nested objects and lists', () => {
    expect(
      formPairs({
        email: 'a@b.co',
        metadata: { plan: 'pro', seats: 3 },
        items: [{ price: 'p_1' }, { price: 'p_2' }],
        expand: ['customer'],
        live: false,
        skip: null,
      }),
    ).toEqual([
      ['email', 'a@b.co'],
      ['metadata[plan]', 'pro'],
      ['metadata[seats]', '3'],
      ['items[0][price]', 'p_1'],
      ['items[1][price]', 'p_2'],
      ['expand[0]', 'customer'],
      ['live', 'false'],
    ])
  })
})
