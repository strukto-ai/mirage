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
import { optionSchema } from './options.ts'

it('takes an ID as text on the command line, in a list too', () => {
  const id = { type: ['string', 'integer'], description: 'Which one.' }
  const properties = {
    id,
    ids: { type: ['array', 'null'], items: { type: ['string', 'integer', 'null'] } },
    first: { type: ['integer', 'null'] },
    filter: {},
  }
  expect(optionSchema({ type: 'object', properties, required: ['id'] })).toEqual({
    type: 'object',
    properties: {
      ...properties,
      id: { type: ['string'], description: 'Which one.' },
      ids: { type: ['array', 'null'], items: { type: ['string', 'null'] } },
    },
    required: ['id'],
  })
})
