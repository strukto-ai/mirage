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

import { expect, it } from 'vitest'
import { boundedJsonl, rowLine } from './normalize.ts'

// Twin of test_a_row_line_spells_numbers_as_typescript_does.
it('spells a row line number as JSON.stringify does', () => {
  const row = { a: 1e19, b: 0.00001, c: 3.4e38, d: { n: [1.5e-7, 2.0] } }
  expect(rowLine(row)).toEqual(
    new TextEncoder().encode(
      '{"a":10000000000000000000,"b":0.00001,"c":3.4e+38,"d":{"n":[1.5e-7,2]}}\n',
    ),
  )
})

it('stops rendering at the first byte overflow', () => {
  const rows = [{ x: 'é' }, { x: 'more' }].values()
  expect(boundedJsonl(rows, 10)).toBeNull()
  expect(rows.next().value).toEqual({ x: 'more' })
  expect(boundedJsonl([{ x: 'é' }], 11)).toEqual(new TextEncoder().encode('{"x":"é"}\n'))
})
