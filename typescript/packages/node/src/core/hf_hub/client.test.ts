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
import type { HfRepoConfig } from '@struktoai/mirage-core/vfs/hf_buckets/config'
import {
  accountOf,
  HfAccountClient,
  HfDatasetsClient,
  hubFor,
} from '@struktoai/mirage-core/core/hf_hub/client'

function datasets(config: HfRepoConfig): HfDatasetsClient {
  return new HfDatasetsClient(accountOf(config), config)
}

describe('HfHubClient', () => {
  it("waits python's 30 seconds without progress unless configured", () => {
    expect(datasets({ repoId: 'a/b' }).account.config.timeout).toBeUndefined()
    expect(datasets({ repoId: 'a/b', timeout: 5 }).account.config.timeout).toBe(5)
  })

  it("rides the mount's own account for its credential and origin", () => {
    const acc = datasets({ repoId: 'a/b', token: 't', endpoint: 'https://hub.example' })
    expect(acc.account.token).toBe('t')
    expect(acc.endpoint).toBe('https://hub.example')
  })

  it.each([
    ['model', 'hf://models/a/b'],
    ['dataset', 'hf://datasets/a/b'],
    ['space', 'hf://spaces/a/b'],
  ])('borrows the CLI account for a %s repository', (kind, uri) => {
    const account = new HfAccountClient({ token: 't', endpoint: 'https://hub.example' })
    const hub = hubFor(account, 'a/b', kind)
    expect(hub.account).toBe(account)
    expect(hub.repoType).toBe(kind)
    expect(hub.bucketUri).toBe(uri)
  })
})
