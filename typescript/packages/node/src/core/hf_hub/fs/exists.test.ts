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

import type { PathSpec } from '@struktoai/mirage-core/types'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HfHubClient } from '@struktoai/mirage-core/core/hf_hub/client'
import * as transport from '@struktoai/mirage-core/core/hf_hub/transport'
import { exists } from '@struktoai/mirage-core/core/hf_hub/fs/exists'
import * as repo from '@struktoai/mirage-core/core/hf_hub/repo'
import { codeOf, ps, rowAt, walking } from '../../../../tests/core/hf_hub/_test_util.ts'
import { HfHubError } from '@struktoai/mirage-core/core/hf_hub/errors'

beforeEach(() => {
  vi.spyOn(repo, 'headCommit').mockResolvedValue('')
})

afterEach(() => {
  vi.restoreAllMocks()
})

async function existsAt(client: HfHubClient, path: PathSpec): Promise<boolean> {
  return exists(client, path, await rowAt(client, path))
}

describe('exists', () => {
  it('is true for a file, a directory and the root, false for an absence', async () => {
    const client = walking()
    expect(await existsAt(client, ps('a.txt'))).toBe(true)
    expect(await existsAt(client, ps('d'))).toBe(true)
    expect(await existsAt(client, ps(''))).toBe(true)
    expect(await existsAt(client, ps('nope'))).toBe(false)
  })

  it('lets a refusal through', async () => {
    // "Cannot see the repo" is not "the file is absent".
    const client = walking()
    vi.mocked(transport.hubGetResponse).mockRejectedValue(new HfHubError('expired', 401))
    expect(await codeOf(() => existsAt(client, ps('a.txt')))).toBe('EACCES')
  })
})
