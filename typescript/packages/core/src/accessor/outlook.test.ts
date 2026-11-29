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
import { parseConfigWithSchema } from '../vfs/secrets.ts'
import { OutlookAccessor, OutlookConfig, resolveOutlookConfig } from './outlook.ts'

describe('outlook config', () => {
  it('reads a blank user id as the signed-in mailbox', () => {
    expect(resolveOutlookConfig({ accessToken: 't', userId: '  ' }).userId).toBeNull()
    expect(resolveOutlookConfig({ accessToken: 't', userId: ' ann ' }).userId).toBe('ann')
  })

  it('refuses an unknown field', () => {
    expect(() =>
      parseConfigWithSchema(OutlookConfig, { access_token: 't', drive_id: 'd' }),
    ).toThrow(/drive_id/)
  })

  it('asks whether the mount is capped when a listing runs', () => {
    let capped = true
    const accessor = new OutlookAccessor({ accessToken: 't' }, () => capped)
    expect(accessor.capped()).toBe(true)
    capped = false
    expect(accessor.capped()).toBe(false)
  })
})
