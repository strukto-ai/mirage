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
import { PathSpec } from '../../types.ts'
import { RedisVFS } from './redis.ts'
import type { RedisStoreLike } from './store.ts'

const PATHS = ['/a.txt', '/b.txt'].map((p) => PathSpec.fromStrPath(p))

function mount(store: Partial<RedisStoreLike> = {}): RedisVFS {
  return new RedisVFS(store as RedisStoreLike)
}

describe('RedisVFS.readMany', () => {
  it('declines a single whole-file read', () => {
    expect(mount().readMany(PATHS.slice(0, 1), {})).toBeNull()
    expect(mount().readMany(PATHS, {})).not.toBeNull()
  })

  it('declines line windows on a store without getWindows', () => {
    const vfs = mount()
    expect(vfs.readMany(PATHS, { firstLines: 1 })).toBeNull()
    expect(vfs.readMany(PATHS, { lastLines: 1 })).toBeNull()
    expect(vfs.readMany(PATHS, { firstLines: 0 })).not.toBeNull()
  })

  it('batches line windows on a store with getWindows', () => {
    const vfs = mount({ getWindows: () => Promise.resolve([]) })
    expect(vfs.readMany(PATHS, { lastLines: 1 })).not.toBeNull()
  })
})
