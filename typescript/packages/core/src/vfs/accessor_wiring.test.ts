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
import { RAMState } from '../core/ram/client.ts'
import { RAMVFS } from './ram/ram.ts'

describe('VFS.client wiring', () => {
  it('RAMVFS exposes a RAMState backed by its store', () => {
    const r = new RAMVFS()
    expect(r.client).toBeInstanceOf(RAMState)
    expect(r.client.store).toBe(r.store)
  })
})
