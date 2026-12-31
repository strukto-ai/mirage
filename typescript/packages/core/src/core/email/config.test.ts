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
import { accessTokenOf, EmailConfig } from './config.ts'
import { parseConfigWithSchema } from '../../vfs/secrets.ts'

const ACCOUNT = { imapHost: 'h', smtpHost: 'h', username: 'u' }

// Mirrors python's tests/core/email/test_config.py.
describe('EmailConfig credentials', () => {
  it.each([
    [{}, 'neither'],
    [{ password: 'p', accessToken: 't' }, 'both'],
  ])('takes exactly one credential (%o)', (credentials, got) => {
    expect(() => parseConfigWithSchema(EmailConfig, { ...ACCOUNT, ...credentials })).toThrow(
      `email auth takes exactly one of password or accessToken; got ${got}`,
    )
  })

  it('sends an access token as given', async () => {
    const config = parseConfigWithSchema(EmailConfig, { ...ACCOUNT, accessToken: 'tok' })
    expect(config.password ?? null).toBeNull()
    expect(await accessTokenOf(config)).toBe('tok')
  })

  it('asks a token function at each login, sync or async', async () => {
    const handed = ['first', 'second']
    const config = parseConfigWithSchema(EmailConfig, {
      ...ACCOUNT,
      accessToken: () => Promise.resolve(handed.shift() ?? ''),
    })
    expect(await accessTokenOf(config)).toBe('first')
    expect(await accessTokenOf(config)).toBe('second')
    expect(
      await accessTokenOf(
        parseConfigWithSchema(EmailConfig, { ...ACCOUNT, accessToken: () => 'sync' }),
      ),
    ).toBe('sync')
  })

  it('has no token for a password account', async () => {
    expect(
      await accessTokenOf(parseConfigWithSchema(EmailConfig, { ...ACCOUNT, password: 'p' })),
    ).toBeNull()
  })
})
