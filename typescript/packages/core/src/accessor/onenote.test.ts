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
import { OneNoteAccessor, OneNoteConfig, resolveOneNoteConfig } from './onenote.ts'

describe('onenote config', () => {
  it('reads a blank user id as the signed-in account', () => {
    expect(resolveOneNoteConfig({ accessToken: 't', userId: '  ' }).userId).toBeNull()
    expect(resolveOneNoteConfig({ accessToken: 't', userId: ' ann ' }).userId).toBe('ann')
  })

  it('refuses an unknown field', () => {
    expect(() =>
      parseConfigWithSchema(OneNoteConfig, { access_token: 't', max_messages: 5 }),
    ).toThrow(/max_messages/)
  })

  it('resolves its config once', () => {
    const accessor = new OneNoteAccessor({ accessToken: 't', timeout: 7 })
    expect(accessor.config.timeout).toBe(7)
  })
})
