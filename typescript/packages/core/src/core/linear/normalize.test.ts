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
import { normalizeProjectIssue } from './normalize.ts'

it('omits the group key and keeps missing fields on a project issue', () => {
  const issue = normalizeProjectIssue({
    id: 'i1',
    identifier: 'STR-1',
    title: 'a',
    state: { id: 's1', name: 'Done' },
    project: { id: 'p1' },
  })
  expect(issue).toEqual({
    id: 'i1',
    identifier: 'STR-1',
    title: 'a',
    url: null,
    state: { id: 's1', name: 'Done' },
  })
})
