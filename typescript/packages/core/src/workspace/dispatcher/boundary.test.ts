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
import { MountMode } from '../../types.ts'
import { RAMVFS } from '../../vfs/ram/ram.ts'
import { Mount } from '../mount/spec.ts'
import { Workspace } from '../workspace/workspace.ts'
import { boundaryFor } from './boundary.ts'
import type { DispatcherView } from './call.ts'

it('bounds a path by the mount that owns it', async () => {
  const ws = new Workspace({ '/data': new Mount(new RAMVFS(), { mode: MountMode.READ }) })
  const { dispatcher } = ws as unknown as { dispatcher: DispatcherView }
  try {
    const owned = boundaryFor(ws.namespace, ws.namespace.tryMountFor('/data/f'), dispatcher)
    expect([owned.prefix, owned.mode]).toEqual(['/data/', MountMode.READ])
    expect(owned.policies).toBe(ws.policies)
    const above = boundaryFor(ws.namespace, null, dispatcher)
    expect([above.prefix, above.mode]).toEqual(['', MountMode.WRITE])
  } finally {
    await ws.close()
  }
})
