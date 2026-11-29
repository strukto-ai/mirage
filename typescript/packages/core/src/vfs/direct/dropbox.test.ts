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
import { parseConfigWithSchema } from '../secrets.ts'
import { DropboxConfig } from './dropbox.ts'

it('takes an access token with no app credentials', () => {
  expect(parseConfigWithSchema(DropboxConfig, { access_token: 't' }).accessToken).toBe('t')
})

const LOGIN: Record<string, string> = { client_id: 'c', client_secret: 's', refresh_token: 'r' }

it('takes a full refresh login', () => {
  expect(parseConfigWithSchema(DropboxConfig, LOGIN).accessToken).toBeUndefined()
})

it.each([...Object.keys(LOGIN), 'access_token'])('refuses a login with an empty %s', (missing) => {
  const config = missing in LOGIN ? { ...LOGIN, [missing]: '' } : { access_token: '' }
  expect(() => parseConfigWithSchema(DropboxConfig, config)).toThrow('accessToken')
})
