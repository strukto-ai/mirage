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
import { VFSName } from '../../types.ts'
import { REGISTRY } from '../registry.ts'
import { OutlookVFS, VFS_MD } from './outlook.ts'

describe('outlook vfs', () => {
  it('is registered by name', async () => {
    const factory = REGISTRY.outlook
    expect(factory).toBeDefined()
    const vfs = await factory?.({ access_token: 't', user_id: 'ann' })
    expect(vfs).toBeInstanceOf(OutlookVFS)
    expect(vfs?.name).toBe(VFSName.OUTLOOK)
    expect((vfs as OutlookVFS).accessor.config.userId).toBe('ann')
  })

  it('keeps listing text only under a walk limit', () => {
    const vfs = new OutlookVFS({ accessToken: 't' })
    vfs.walkLimit = 100
    expect(vfs.accessor.capped()).toBe(true)
    vfs.walkLimit = -1
    expect(vfs.accessor.capped()).toBe(false)
  })

  it('does not know attachment sizes before a read', () => {
    const vfs = new OutlookVFS({ accessToken: 't' })
    expect(vfs.sizesAlwaysKnown).toBe(false)
    expect(vfs.cachesReads).toBe(true)
  })

  it('names the layout and the Graph fields', () => {
    const rendered = VFS_MD.replace(/\{prefix\}/g, '/outlook')
    expect(rendered).toContain('<subject>__<message-id>.outlook.json')
    expect(rendered).toContain('.from.emailAddress')
    expect(rendered).toContain('read-only')
  })
})
