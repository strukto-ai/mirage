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

import { afterEach, describe, expect, it, vi } from 'vitest'
import { accountOf, HfHubAccessor } from '../../accessor/hf_hub.ts'
import { Absence, classifyAbsence } from './repo.ts'

describe('classifyAbsence', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  const config = { repoId: 'a/b', revision: 'feature/foo' }
  const accessor = new HfHubAccessor(accountOf(config), config)

  function answer(status: number, code: string) {
    return vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('{}', { status, headers: { 'X-Error-Code': code } }))
  }

  it.each([
    [404, 'RepoNotFound', Absence.REPO],
    [404, 'RevisionNotFound', Absence.REVISION],
    [200, '', Absence.PRESENT],
  ])('asks for the revision as one segment and reads %i %s', async (status, code, absence) => {
    const fetch = answer(status, code)
    expect(await classifyAbsence(accessor)).toBe(absence)
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://huggingface.co/api/models/a/b/revision/feature%2Ffoo',
    ])
  })

  it('throws a refusal that names no absence', async () => {
    answer(401, '')
    await expect(classifyAbsence(accessor)).rejects.toMatchObject({ status: 401 })
  })
})
