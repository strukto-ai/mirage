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

import { expect, it, vi } from 'vitest'
import { commandScope } from '../../cache/index/scope.ts'
import type { Runtime } from '../../runtime/base.ts'
import type * as asyncContextModule from '../../stdlib/contextvars.ts'
import { FileStat, FileType } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Workspace } from '../workspace/workspace.ts'
import { Mount } from './spec.ts'

// The browser-runtime branch under node's test runner: no task isolation, so
// a host's call finds the frame of a command that is running.
vi.mock('../../stdlib/contextvars.ts', async (importOriginal) => {
  const real = await importOriginal<typeof asyncContextModule>()
  return {
    ...real,
    asyncContextIsolatesTasks: false,
    createAsyncContext<T>() {
      return new real.FallbackStorage<T>()
    },
  }
})

class Listed extends RAMVFS {
  listings = 0

  override readdir(): Promise<FileStat[]> {
    this.listings += 1
    return Promise.resolve([new FileStat({ name: 'a', type: FileType.FILE, size: 1 })])
  }
}

const NATIVE = {
  settle: () => Promise.resolve(),
  fileEffectsDispatched: false,
  machine: null,
} as unknown as Runtime

it.each([
  ["a host's drop leaves", (ws: Workspace) => ws.registry.dropCaches(), 1],
  ["a runtime's own write takes", (ws: Workspace) => ws.registry.settle(NATIVE), 2],
])('%s a running command its listings', async (_, drop, listings) => {
  const vfs = new Listed()
  const ws = new Workspace({ '/m': new Mount(vfs, { index: { ttl: 600 } }) })
  try {
    await commandScope(async () => {
      await ws.dispatch('readdir', '/m')
      await drop(ws)
      await ws.dispatch('readdir', '/m')
      expect(vfs.listings).toBe(listings)
    })
    await commandScope(() => ws.dispatch('readdir', '/m'))
    expect(vfs.listings).toBe(2)
  } finally {
    await ws.close()
  }
})
