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
import { filterGroup } from './filters.ts'

it('joins conditions into one group', () => {
  expect(filterGroup('amount>=1000 AND stage@!=won, lost AND !owner')).toEqual({
    filters: [
      { propertyName: 'amount', operator: 'GTE', value: '1000' },
      { propertyName: 'stage', operator: 'NOT_IN', values: ['won', 'lost'] },
      { propertyName: 'owner', operator: 'NOT_HAS_PROPERTY' },
    ],
  })
  const present = { filters: [{ propertyName: 'email', operator: 'HAS_PROPERTY' }] }
  expect(filterGroup('email')).toEqual(present)
  expect(filterGroup('email?')).toEqual(present)
})

it.each(['', 'a b', '!email?'])('refuses %j', (text) => {
  expect(() => filterGroup(text)).toThrow('invalid filter condition')
})
