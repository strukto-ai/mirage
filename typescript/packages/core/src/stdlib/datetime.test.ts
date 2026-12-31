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
import { isoformat } from './datetime.ts'

it.each([
  [new Date(Date.UTC(2026, 0, 5, 9, 30)), undefined, '2026-01-05T09:30:00+00:00'],
  [new Date(Date.UTC(2026, 0, 5, 9, 30, 0, 120)), undefined, '2026-01-05T09:30:00.120000+00:00'],
  [new Date(Date.UTC(2026, 0, 5, 9, 30, 0, 123)), '123456', '2026-01-05T09:30:00.123456+00:00'],
])('writes %s with fraction %s as %s', (when, digits, expected) => {
  expect(isoformat(when, digits)).toBe(expected)
})
