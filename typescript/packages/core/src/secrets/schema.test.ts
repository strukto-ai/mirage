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
import * as z from 'zod'
import { secretSchema, secretStr } from './schema.ts'

it('marks only the secret field and keeps its validation', () => {
  const field = z.string().min(2)
  const marked = secretSchema(field)
  expect(field.meta()).toBeUndefined()
  expect(marked.meta()).toMatchObject({ mirageSecret: true })
  expect(marked.safeParse('a').success).toBe(false)
  expect(marked.parse('ok')).toBe('ok')
  expect(secretStr().meta()).toMatchObject({ mirageSecret: true })
})
